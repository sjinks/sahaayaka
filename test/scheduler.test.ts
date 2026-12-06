import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Probot } from 'probot';
import { register } from '../src/app.js';
import { Discovery } from '../src/discovery.js';
import { Engine } from '../src/engine.js';
import type { Gateway } from '../src/github.js';
import { RetryPolicy } from '../src/retry.js';
import { Store } from '../src/store.js';
import type { Target } from '../src/types.js';
import { WorkQueue } from '../src/work-queue.js';

void test('webhooks precede background work and promote a queued key once', () => {
    const queue = new WorkQueue(() => 10);
    queue.enqueue('background', false);
    queue.enqueue('urgent', true);
    assert.equal(queue.takeDue(() => 0)?.key, 'urgent');
    queue.enqueue('background', true);
    queue.enqueue('background', true);
    assert.deepEqual(
        queue.stats(() => 0),
        {
            webhook: 1,
            deadline: 0,
            background: 0,
            oldestEnqueuedAt: 10,
            deferred: 0,
        },
    );
    assert.equal(queue.takeDue(() => 0)?.key, 'background');
    assert.equal(
        queue.takeDue(() => 0),
        null,
    );
});

void test('deferred keys wait while background work eventually gets a turn', () => {
    let now = 0;
    const queue = new WorkQueue(() => now);
    queue.enqueue('deferred', true);
    queue.enqueue('background', false);
    for (let index = 0; index < 9; index += 1) {
        queue.enqueue(`webhook-${index}`, true);
    }
    const dueAt = (key: string): number => (key === 'deferred' ? 5_000 : 0);
    assert.equal(queue.stats(dueAt).deferred, 1);
    for (let index = 0; index < 8; index += 1) {
        assert.equal(queue.takeDue(dueAt)?.key, `webhook-${index}`);
    }
    assert.equal(queue.takeDue(dueAt)?.key, 'background');
    now = 5_000;
    assert.equal(queue.takeDue(dueAt)?.key, 'deferred');
    assert.equal(queue.takeDue(dueAt)?.key, 'webhook-8');
});

void test('failed initial discovery stays unready and retries after the API cooldown', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const directory = mkdtempSync(join(tmpdir(), 'sahaayaka-scheduler-'));
    const store = new Store(join(directory, 'state.sqlite'));
    let requests = 0;
    const limited = Object.assign(new Error('rate limited'), {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '5' } },
    });
    const app = {
        on: () => undefined,
        auth: () =>
            Promise.resolve({
                rest: {
                    apps: {
                        listInstallations: () => {
                            requests += 1;
                            return requests === 1 ? Promise.reject(limited) : Promise.resolve({ data: [] });
                        },
                    },
                },
                paginate: async (method: () => Promise<{ data: unknown }>) => (await method()).data,
            }),
        log: { error: () => undefined },
    } as unknown as Probot;
    const runtime = register(app, store, 42, 10_000);
    t.after(async () => {
        await runtime.stop();
        rmSync(directory, { recursive: true, force: true });
    });
    await runtime.drain();
    assert.equal(requests, 1);
    assert.equal(runtime.status().initialDiscoveryComplete, false);
    assert.equal(runtime.status().discovery.failures, 1);
    assert.equal(runtime.status().backoffUntil, 5_000);
    t.mock.timers.tick(4_999);
    await runtime.drain();
    assert.equal(requests, 1);
    t.mock.timers.tick(1);
    await runtime.drain();
    assert.equal(requests, 2);
    assert.equal(runtime.status().initialDiscoveryComplete, true);
    assert.equal(runtime.status().discovery.failures, 1);
    assert.equal(runtime.status().discovery.retryAt, null);
});

void test('lifecycle bursts coalesce and discovery observes reconciliation cooldown', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const directory = mkdtempSync(join(tmpdir(), 'sahaayaka-discovery-schedule-'));
    const store = new Store(join(directory, 'state.sqlite'));
    let requests = 0;
    const app = {
        auth: () =>
            Promise.resolve({
                rest: {
                    apps: {
                        listInstallations: () => {
                            requests += 1;
                            return Promise.resolve({ data: [] });
                        },
                    },
                },
                paginate: async (method: () => Promise<{ data: unknown }>) => (await method()).data,
            }),
        log: { error: () => undefined },
    } as unknown as Probot;
    const retry = new RetryPolicy();
    const discovery = new Discovery(
        app,
        store,
        () => true,
        () => undefined,
        300_000,
        retry,
    );
    t.after(async () => {
        await discovery.stop();
        store.close();
        rmSync(directory, { recursive: true, force: true });
    });
    await discovery.drain();
    for (let event = 0; event < 20; event += 1) {
        discovery.requestSoon();
    }
    await discovery.drain();
    assert.equal(requests, 1);
    t.mock.timers.tick(999);
    await discovery.drain();
    assert.equal(requests, 1);
    t.mock.timers.tick(1);
    await discovery.drain();
    assert.equal(requests, 2);
    retry.failure(
        'reconciliation',
        Object.assign(new Error('primary rate limit'), {
            status: 403,
            response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '5' } },
        }),
    );
    discovery.request();
    await discovery.drain();
    t.mock.timers.tick(3_999);
    await discovery.drain();
    assert.equal(requests, 2);
    t.mock.timers.tick(1);
    await discovery.drain();
    assert.equal(requests, 3);
});

void test('deferred installations retry at the earliest deadline without blocking healthy scans', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const directory = mkdtempSync(join(tmpdir(), 'sahaayaka-installation-retry-'));
    const store = new Store(join(directory, 'state.sqlite'));
    const retry = new RetryPolicy();
    const attempts: number[] = [];
    const failures = new Set([1, 2]);
    const app = {
        auth: (id?: number) =>
            Promise.resolve({
                rest: {
                    apps: {
                        listInstallations: () => Promise.resolve({ data: [{ id: 1 }, { id: 2 }, { id: 3 }] }),
                        listReposAccessibleToInstallation: () => {
                            attempts.push(id ?? 0);
                            if (failures.delete(id ?? 0)) {
                                return Promise.reject(
                                    Object.assign(new Error('temporary failure'), {
                                        status: 429,
                                        response: { headers: { 'retry-after': id === 1 ? '1' : '2' } },
                                    }),
                                );
                            }
                            return Promise.resolve({ data: { total_count: 0, repositories: [] } });
                        },
                    },
                },
                paginate: async (method: () => Promise<{ data: unknown }>) => (await method()).data,
            }),
        log: { error: () => undefined },
    } as unknown as Probot;
    const discovery = new Discovery(
        app,
        store,
        () => true,
        () => undefined,
        300_000,
        retry,
    );
    t.after(async () => {
        await discovery.stop();
        store.close();
        rmSync(directory, { recursive: true, force: true });
    });
    await discovery.drain();
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.deepEqual(store.activeInstallationIds(), [3]);
    t.mock.timers.tick(999);
    await discovery.drain();
    assert.deepEqual(attempts, [1, 2, 3]);
    t.mock.timers.tick(1);
    await discovery.drain();
    assert.deepEqual(attempts, [1, 2, 3, 1, 3]);
    assert.equal(store.installationDenied(1), false);
    t.mock.timers.tick(1_000);
    await discovery.drain();
    assert.deepEqual(attempts, [1, 2, 3, 1, 3, 1, 2, 3]);
    assert.deepEqual(store.activeInstallationIds(), [1, 2, 3]);
    await discovery.stop();
    const completed = attempts.length;
    t.mock.timers.tick(300_000);
    assert.equal(attempts.length, completed);
});

void test(
    'an in-flight failure retains a newer queued installation identity and cooldown',
    { timeout: 5_000 },
    async (t) => {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
        const directory = mkdtempSync(join(tmpdir(), 'sahaayaka-retry-identity-'));
        const store = new Store(join(directory, 'state.sqlite'));
        const initial: Target = {
            key: '1:2',
            owner: 'owner',
            repo: 'repo',
            repositoryId: 1,
            installationId: 3,
            pullNumber: 2,
            headSha: 'head',
            baseSha: 'base',
            mergeSha: null,
            draft: false,
            startedAt: 0,
            activityAt: 0,
            generation: 0,
            checkId: null,
            reviewId: null,
            signature: null,
            snapshotHash: null,
            closed: false,
        };
        store.put(initial);
        const handlers = new Map<string, (context: unknown) => void>();
        const attempts: number[] = [];
        const failures: { installationId: number }[] = [];
        let installations = [{ id: 3 }, { id: 4 }];
        let discoveryLimited = true;
        let rejectOld!: (error: Error) => void;
        const oldRequest = new Promise<never>((_resolve, reject) => {
            rejectOld = reject;
        });
        let signalStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            signalStarted = resolve;
        });
        const limited = (seconds: number): Error =>
            Object.assign(new Error('rate limited'), {
                status: 429,
                response: { headers: { 'retry-after': String(seconds) } },
            });
        // Only the GitHub boundary is faked; discovery, retry scheduling, queue and SQLite are real.
        const app = {
            on: (events: string | string[], callback: (context: unknown) => void) => {
                for (const event of Array.isArray(events) ? events : [events]) {
                    handlers.set(event, callback);
                }
            },
            auth: (id?: number) =>
                Promise.resolve({
                    rest: {
                        apps: {
                            listInstallations: () => Promise.resolve({ data: installations }),
                            listReposAccessibleToInstallation: () => {
                                if (id === 4 && discoveryLimited) {
                                    return Promise.reject(limited(30));
                                }
                                return Promise.resolve({
                                    data: {
                                        total_count: 1,
                                        repositories: [{ id: 1, name: 'repo', owner: { login: 'owner' } }],
                                    },
                                });
                            },
                        },
                        repos: { getBranch: () => Promise.resolve({ data: { commit: { sha: 'base' } } }) },
                        pulls: {
                            list: () =>
                                Promise.resolve({
                                    data: [
                                        {
                                            number: 2,
                                            head: { sha: 'head' },
                                            base: { sha: 'base', ref: 'main' },
                                            merge_commit_sha: null,
                                            draft: false,
                                        },
                                    ],
                                }),
                            get: () => {
                                attempts.push(id ?? 0);
                                if (id === 3) {
                                    signalStarted();
                                    return oldRequest;
                                }
                                return Promise.reject(limited(60));
                            },
                        },
                    },
                    paginate: async (method: () => Promise<{ data: unknown }>) => (await method()).data,
                }),
            log: {
                debug: () => undefined,
                error: (data: { installationId: number }, message: string) => {
                    if (message === 'CI reconciliation failed') {
                        failures.push(data);
                    }
                },
            },
        } as unknown as Probot;
        const runtime = register(app, store, 42);
        t.after(async () => {
            rejectOld(limited(10));
            await runtime.stop();
            rmSync(directory, { recursive: true, force: true });
        });
        await started;
        store.put({ ...initial, installationId: 4, generation: 1 });
        installations = [{ id: 4 }];
        const status = handlers.get('status');
        assert.ok(status);
        status({
            id: 'new-installation-delivery',
            repo: () => ({ owner: 'owner', repo: 'repo' }),
            payload: { installation: { id: 4 }, repository: { id: 1 }, sha: 'head' },
        });
        rejectOld(limited(10));
        await runtime.drain();
        assert.deepEqual(attempts, [3]);
        assert.equal(failures[0]?.installationId, 3, 'attribute the failed request to its original installation');
        assert.equal(runtime.status().queue.deferred, 1);
        t.mock.timers.tick(10_000);
        await runtime.drain();
        assert.deepEqual(attempts, [3], 'the old installation deadline must not release the new installation');
        t.mock.timers.tick(19_999);
        await runtime.drain();
        assert.deepEqual(attempts, [3]);
        discoveryLimited = false;
        t.mock.timers.tick(1);
        await runtime.drain();
        assert.deepEqual(attempts, [3, 4]);
        assert.equal(store.get('1:2')?.installationId, 4);
    },
);

void test('a rate-limited reconciliation preserves the original error and makes no failure writes', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'sahaayaka-rate-limit-'));
    const store = new Store(join(directory, 'state.sqlite'));
    t.after(() => {
        store.close();
        rmSync(directory, { recursive: true, force: true });
    });
    const target: Target = {
        key: '1:2',
        owner: 'owner',
        repo: 'repo',
        repositoryId: 1,
        installationId: 3,
        pullNumber: 2,
        headSha: 'head',
        baseSha: 'base',
        mergeSha: null,
        draft: false,
        startedAt: 0,
        activityAt: 0,
        generation: 0,
        checkId: 9,
        reviewId: 8,
        signature: null,
        snapshotHash: null,
        closed: false,
    };
    store.put(target);
    const limited = Object.assign(new Error('secondary rate limit'), {
        status: 403,
        response: { headers: { 'retry-after': '20' } },
    });
    let writes = 0;
    const gateway = {
        pull: () => Promise.reject(limited),
        publish: () => {
            writes += 1;
            return Promise.resolve(9);
        },
        dismiss: () => {
            writes += 1;
            return Promise.resolve();
        },
    } as unknown as Gateway;
    await assert.rejects(new Engine(store).reconcile(target.key, gateway), (error: unknown) => error === limited);
    assert.equal(writes, 0);
});
