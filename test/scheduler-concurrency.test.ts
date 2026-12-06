import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { type TestContext, test } from 'node:test';
import type { Probot } from 'probot';
import { register } from '../src/app.js';
import { Engine } from '../src/engine.js';
import { Store } from '../src/store.js';
import type { Target } from '../src/types.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let complete!: () => void;
    const promise = new Promise<void>((resolve) => {
        complete = resolve;
    });
    return { promise, resolve: complete };
}

async function waitFor(condition: () => boolean): Promise<void> {
    const deadline = performance.now() + 5_000;
    while (!condition()) {
        assert.ok(performance.now() < deadline, 'scheduler condition did not become true');
        await nextTurn();
    }
}

function target(installationId: number, pullNumber: number): Target {
    return {
        key: `${installationId}:${pullNumber}`,
        owner: 'owner',
        repo: `repo-${installationId}`,
        repositoryId: installationId,
        installationId,
        pullNumber,
        headSha: `head-${pullNumber}`,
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
}

function fixture(
    t: TestContext,
    targets: Target[],
    execute: (key: string) => Promise<number | undefined>,
    concurrency: number,
    release: () => void,
): {
    runtime: ReturnType<typeof register>;
    store: Store;
    notify: (target: Target) => void;
    stop: () => Promise<void>;
    authCalls: Map<number, number>;
} {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 0 });
    const directory = mkdtempSync(join(tmpdir(), 'sahaayaka-concurrency-'));
    const store = new Store(join(directory, 'state.sqlite'));
    for (const item of targets) {
        store.put(item);
    }
    // Reconciliation is the scheduler's task boundary: controllable promises
    // expose dispatch, overlap, deadlines, and shutdown without emulating CI.
    // Discovery, queueing, retries, timers, and SQLite remain real.
    t.mock.method(Engine.prototype, 'reconcile', execute);
    const installations = [...new Set(targets.map((item) => item.installationId))];
    const handlers = new Map<string, (context: unknown) => void>();
    const authCalls = new Map<number, number>();
    const app = {
        on: (events: string | string[], callback: (context: unknown) => void) => {
            for (const event of Array.isArray(events) ? events : [events]) {
                handlers.set(event, callback);
            }
        },
        auth: (id?: number) => {
            if (id !== undefined) {
                authCalls.set(id, (authCalls.get(id) ?? 0) + 1);
            }
            return Promise.resolve({
                rest: {
                    apps: {
                        listInstallations: () =>
                            Promise.resolve({ data: installations.map((value) => ({ id: value })) }),
                        listReposAccessibleToInstallation: () =>
                            Promise.resolve({
                                data: {
                                    total_count: 1,
                                    repositories: [{ id, name: `repo-${id}`, owner: { login: 'owner' } }],
                                },
                            }),
                    },
                    repos: { getBranch: () => Promise.resolve({ data: { commit: { sha: 'base' } } }) },
                    pulls: {
                        list: () =>
                            Promise.resolve({
                                data: targets
                                    .filter((item) => item.installationId === id)
                                    .map((item) => ({
                                        number: item.pullNumber,
                                        head: { sha: item.headSha },
                                        base: { sha: item.baseSha, ref: 'master' },
                                        merge_commit_sha: null,
                                        draft: false,
                                    })),
                            }),
                    },
                },
                paginate: async (method: (params: unknown) => Promise<{ data: unknown }>, params: unknown) =>
                    (await method(params)).data,
            });
        },
        log: { debug: () => undefined, error: () => undefined },
    } as unknown as Probot;
    const runtime = register(app, store, 42, 30_000, undefined, undefined, concurrency);
    let stopping: Promise<void> | undefined;
    const stop = (): Promise<void> => {
        stopping ??= runtime.stop();
        return stopping;
    };
    t.after(async () => {
        release();
        await stop();
        rmSync(directory, { recursive: true, force: true });
    });
    let delivery = 0;
    return {
        runtime,
        store,
        stop,
        authCalls,
        notify(item): void {
            const handler = handlers.get('status');
            assert.ok(handler);
            delivery += 1;
            handler({
                id: `status-${delivery}`,
                repo: () => ({ owner: item.owner, repo: item.repo }),
                payload: {
                    installation: { id: item.installationId },
                    repository: { id: item.repositoryId },
                    sha: item.headSha,
                },
            });
        },
    };
}

void test(
    'a due settling recheck runs ahead of the polling backlog when a worker becomes free',
    { timeout: 10_000 },
    async (t) => {
        const blocked = deferred();
        const entered = deferred();
        const order: string[] = [];
        let firstPass = true;
        const { runtime } = fixture(
            t,
            [target(1, 1), target(1, 2), target(1, 3), target(1, 4)],
            async (key) => {
                order.push(key);
                if (key === '1:1' && firstPass) {
                    firstPass = false;
                    return 10_000;
                }
                if (key === '1:2') {
                    entered.resolve();
                    await blocked.promise;
                }
                return undefined;
            },
            1,
            blocked.resolve,
        );

        await entered.promise;
        t.mock.timers.tick(10_000);
        assert.equal(runtime.status().queue.deadline, 1);
        blocked.resolve();
        await runtime.drain();
        assert.deepEqual(order, ['1:1', '1:2', '1:1', '1:3', '1:4']);
        assert.equal(runtime.status().queue.deadline, 0);
    },
);

void test(
    'a failed due recheck retains deadline priority after backoff instead of returning to the polling tail',
    { timeout: 10_000 },
    async (t) => {
        const firstBlock = deferred();
        const secondBlock = deferred();
        const enteredFirst = deferred();
        const enteredSecond = deferred();
        const order: string[] = [];
        let rechecks = 0;
        const { runtime } = fixture(
            t,
            [target(1, 1), target(1, 2), target(1, 3), target(1, 4)],
            async (key) => {
                order.push(key);
                if (key === '1:1') {
                    rechecks += 1;
                    if (rechecks === 1) {
                        return 10_000;
                    }
                    if (rechecks === 2) {
                        throw new Error('transient reconciliation failure');
                    }
                } else if (key === '1:2') {
                    enteredFirst.resolve();
                    await firstBlock.promise;
                } else if (key === '1:3') {
                    enteredSecond.resolve();
                    await secondBlock.promise;
                }
                return undefined;
            },
            1,
            () => {
                firstBlock.resolve();
                secondBlock.resolve();
            },
        );

        await enteredFirst.promise;
        t.mock.timers.tick(10_000);
        firstBlock.resolve();
        await enteredSecond.promise;
        assert.equal(runtime.status().reconcile.failed, 1);
        assert.equal(runtime.status().queue.deadline, 1);
        assert.equal(runtime.status().queue.deferred, 1);
        t.mock.timers.tick(1_000);
        secondBlock.resolve();
        await runtime.drain();
        assert.deepEqual(order, ['1:1', '1:2', '1:1', '1:3', '1:1', '1:4']);
        assert.equal(runtime.status().queue.deadline, 0);
    },
);

void test(
    'bounded workers refill independently while duplicate events remain serialized per target',
    { timeout: 10_000 },
    async (t) => {
        const first = deferred();
        const second = deferred();
        const active = new Set<string>();
        const attempts: string[] = [];
        let maximum = 0;
        let overlaps = 0;
        const firstTarget = target(1, 1);
        const items = [firstTarget, target(1, 2), target(1, 3)];
        const { runtime, notify, authCalls } = fixture(
            t,
            items,
            async (key) => {
                if (active.has(key)) {
                    overlaps += 1;
                    throw new Error('reconciliations of one target overlapped');
                }
                active.add(key);
                maximum = Math.max(maximum, active.size);
                attempts.push(key);
                try {
                    if (key === '1:1') {
                        await first.promise;
                    } else if (key === '1:2') {
                        await second.promise;
                    }
                    return undefined;
                } finally {
                    active.delete(key);
                }
            },
            2,
            () => {
                first.resolve();
                second.resolve();
            },
        );

        await waitFor(() => attempts.length >= 2);
        assert.equal(runtime.status().queue.active, 2);
        assert.deepEqual(attempts, ['1:1', '1:2']);
        assert.equal(authCalls.get(1), 2, 'discovery and all workers share one additional installation authentication');
        notify(firstTarget);
        notify(firstTarget);
        notify(firstTarget);
        second.resolve();
        await waitFor(() => attempts.includes('1:3') && runtime.status().queue.active === 1);
        assert.deepEqual(attempts, ['1:1', '1:2', '1:3']);
        assert.equal(runtime.status().queue.webhook, 1);
        assert.equal(maximum, 2);
        t.mock.timers.tick(10_000);
        assert.equal(attempts.filter((key) => key === '1:1').length, 1);
        first.resolve();
        await runtime.drain();
        assert.deepEqual(attempts, ['1:1', '1:2', '1:3', '1:1']);
        assert.equal(runtime.status().queue.active, 0);
        assert.equal(runtime.status().queue.running, false);
        assert.equal(overlaps, 0);
        assert.equal(runtime.status().reconcile.failed, 0);
    },
);

void test(
    'concurrent rate limits defer new starts only for that installation while healthy work proceeds',
    { timeout: 10_000 },
    async (t) => {
        const limited = deferred();
        const inFlight = deferred();
        const attempts: string[] = [];
        let failed = false;
        const error = Object.assign(new Error('rate limited'), {
            status: 429,
            response: { headers: { 'retry-after': '10' } },
        });
        const { runtime } = fixture(
            t,
            [target(1, 1), target(1, 2), target(1, 3), target(2, 1)],
            async (key) => {
                attempts.push(key);
                if (key === '1:1' && !failed) {
                    await limited.promise;
                    failed = true;
                    throw error;
                }
                if (key === '1:2') {
                    await inFlight.promise;
                }
                return undefined;
            },
            2,
            () => {
                limited.resolve();
                inFlight.resolve();
            },
        );

        await waitFor(() => attempts.length >= 2);
        limited.resolve();
        await waitFor(() => attempts.includes('2:1'));
        assert.equal(attempts.includes('1:3'), false);
        inFlight.resolve();
        await runtime.drain();
        assert.equal(runtime.status().queue.deferred, 2);
        t.mock.timers.tick(9_999);
        await runtime.drain();
        assert.deepEqual(attempts, ['1:1', '1:2', '2:1']);
        t.mock.timers.tick(1);
        await runtime.drain();
        assert.equal(attempts.filter((key) => key === '1:1').length, 2);
        assert.equal(attempts.filter((key) => key === '1:3').length, 1);
        assert.equal(runtime.status().queue.deferred, 0);
    },
);

void test(
    'shutdown waits for every active worker and does not start the remaining backlog',
    { timeout: 10_000 },
    async (t) => {
        const first = deferred();
        const second = deferred();
        const attempts: string[] = [];
        const { runtime, store, stop } = fixture(
            t,
            [target(1, 1), target(1, 2), target(1, 3)],
            async (key) => {
                attempts.push(key);
                await (key === '1:1' ? first.promise : second.promise);
                return undefined;
            },
            2,
            () => {
                first.resolve();
                second.resolve();
            },
        );

        await waitFor(() => attempts.length >= 2);
        let stopped = false;
        const stopping = stop().then(() => {
            stopped = true;
        });
        first.resolve();
        await waitFor(() => runtime.status().queue.active === 1);
        assert.equal(stopped, false);
        assert.equal(store.ping(), true);
        assert.deepEqual(attempts, ['1:1', '1:2']);
        second.resolve();
        await stopping;
        assert.equal(store.ping(), false);
        assert.deepEqual(attempts, ['1:1', '1:2']);
    },
);
