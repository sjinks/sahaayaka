import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { Engine } from '../src/engine.js';
import type { Gateway, Pull } from '../src/github.js';
import { type Policy, policySchema } from '../src/policy.js';
import { Store } from '../src/store.js';
import type { Outcome, Snapshot, Target } from '../src/types.js';

function target(): Target {
    return {
        key: '1:2',
        owner: 'owner',
        repo: 'repo',
        repositoryId: 1,
        installationId: 2,
        pullNumber: 3,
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
}

function fixture(t: TestContext): { store: Store; path: string; close: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'sahaayaka-test-'));
    const path = join(dir, 'state.sqlite');
    const store = new Store(path);
    let closed = false;
    const close = (): void => {
        if (!closed) {
            store.close();
            closed = true;
        }
    };
    t.after(() => {
        close();
        rmSync(dir, { recursive: true, force: true });
    });
    store.put(target());
    return { store, path, close };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let complete!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
        complete = resolve;
    });
    return { promise, resolve: complete };
}

function fakeGateway(): {
    calls: string[];
    gateway: Gateway;
    setPull: (value: Partial<Pull>) => void;
    setPolicy: (value: Record<string, unknown>) => void;
    setSnapshot: (value: Snapshot) => void;
} {
    const calls: string[] = [];
    const remoteChecks = new Map<string, number>();
    let pull: Pull = { headSha: 'head', baseSha: 'base', mergeSha: null, draft: false, closed: false, changedFiles: 1 };
    let policy: Policy = policySchema.parse({ settleSeconds: 10 });
    let snapshot: Snapshot = {
        checks: [{ key: 'head:build', name: 'build', appId: 1, status: 'completed', conclusion: 'success', url: '' }],
        files: ['src/index.ts'],
    };
    const gateway: Gateway = {
        pull() {
            calls.push('pull');
            return Promise.resolve({ ...pull });
        },
        policy() {
            calls.push('policy');
            return Promise.resolve(policy);
        },
        snapshot() {
            calls.push('snapshot');
            return Promise.resolve(snapshot);
        },
        create(target) {
            const externalId = `${target.key}:${target.headSha}:${target.baseSha}`;
            const existing = remoteChecks.get(externalId);
            if (existing !== undefined) {
                calls.push('recover');
                return Promise.resolve(existing);
            }

            calls.push('create');
            remoteChecks.set(externalId, 10);
            return Promise.resolve(10);
        },
        publish(target, state) {
            calls.push(`publish:${state}`);
            assert.ok(target.checkId !== null);
            return Promise.resolve(target.checkId);
        },
        cancelPendingChecks() {
            calls.push('cancelPendingChecks');
            return Promise.resolve();
        },
        approve() {
            calls.push('approve');
            return Promise.resolve(20);
        },
        dismiss() {
            calls.push('dismiss');
            return Promise.resolve();
        },
    };
    return {
        calls,
        gateway,
        setPull(value: Partial<Pull>): void {
            pull = { ...pull, ...value };
        },
        setPolicy(value: Record<string, unknown>): void {
            policy = policySchema.parse({ settleSeconds: 10, ...value });
        },
        setSnapshot(value: Snapshot): void {
            snapshot = value;
        },
    };
}

void test('settling returns the exact deadline and rechecks CI before success', async (t) => {
    const { store } = fixture(t);
    let now = 1_000;
    const engine = new Engine(store, () => now);
    const { calls, gateway, setSnapshot } = fakeGateway();

    assert.equal(await engine.reconcile('1:2', gateway), 11_000);
    assert.equal(store.get('1:2')?.signature?.includes('"state":"pending"'), true);

    now = 11_000;
    setSnapshot({
        checks: [{ key: 'head:build', name: 'build', appId: 1, status: 'in_progress', conclusion: null, url: '' }],
        files: ['src/index.ts'],
    });
    assert.equal(await engine.reconcile('1:2', gateway), 3_600_000);
    assert.equal(calls.includes('publish:success'), false);
});

void test('policy changes while fetching CI prevent stale success and approval', async (t) => {
    const { store } = fixture(t);
    let now = 1_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ approve: true });
    await engine.reconcile('1:2', fake.gateway);

    now = 11_000;
    const gateway: Gateway = {
        ...fake.gateway,
        async snapshot(target, pull) {
            const snapshot = await fake.gateway.snapshot(target, pull);
            fake.setPolicy({ approve: false, requiredChecks: [{ name: 'security' }] });
            return snapshot;
        },
    };

    assert.equal(await engine.reconcile('1:2', gateway), 3_600_000);
    assert.deepEqual(JSON.parse(store.get('1:2')?.signature ?? 'null'), {
        state: 'pending',
        summary: 'Missing required check: security',
    });
    assert.equal(fake.calls.includes('publish:success'), false);
    assert.equal(store.get('1:2')?.reviewId, null);
});

for (const missing of [false, true]) {
    void test(`CI timeout expires exactly at its deadline for ${missing ? 'missing' : 'running'} checks`, async (t) => {
        const { store } = fixture(t);
        let now = 59_999;
        const engine = new Engine(store, () => now);
        const fake = fakeGateway();
        fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [{ name: 'build' }] });
        fake.setSnapshot({
            checks: missing
                ? []
                : [{ key: 'head:build', name: 'build', appId: 1, status: 'in_progress', conclusion: null, url: '' }],
            files: ['src/index.ts'],
        });

        assert.equal(await engine.reconcile('1:2', fake.gateway), 60_000);
        assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');
        now = 60_000;
        assert.equal(await engine.reconcile('1:2', fake.gateway), undefined);
        const outcome = JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome;
        assert.equal(outcome.state, 'failure');
        assert.ok(outcome.summary.startsWith('Timed out waiting for CI.\n'));
        assert.equal(store.get('1:2')?.ciWaiting, true);
        now = 61_000;
        await engine.reconcile('1:2', fake.gateway);
        assert.equal(store.get('1:2')?.startedAt, 0);
    });
}

void test('fresh pending CI after success restarts timeout but duplicate snapshots do not', async (t) => {
    const { store } = fixture(t);
    let now = 1_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ timeoutSeconds: 60 });
    await engine.reconcile('1:2', fake.gateway);
    now = 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'success');

    now = 100_000;
    fake.setSnapshot({
        checks: [{ key: 'head:build', name: 'build', appId: 1, status: 'in_progress', conclusion: null, url: '' }],
        files: ['src/index.ts'],
    });
    assert.equal(await engine.reconcile('1:2', fake.gateway), 160_000);
    assert.equal(store.get('1:2')?.startedAt, 100_000);
    assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');

    now = 120_000;
    engine.invalidateSnapshot('1:2');
    assert.equal(await engine.reconcile('1:2', fake.gateway), 160_000);
    assert.equal(store.get('1:2')?.startedAt, 100_000);
});

for (const work of ['duplicate', 'new-attempt', 'missing'] as const) {
    void test(`timeout history survives error recovery and restart for ${work} CI`, async (t) => {
        const { store, path, close } = fixture(t);
        let now = 0;
        const engine = new Engine(store, () => now);
        const fake = fakeGateway();
        fake.setPolicy({ timeoutSeconds: 60 });
        const running = {
            key: 'head:build',
            attempt: '100:1',
            name: 'build',
            appId: 1,
            status: 'queued',
            conclusion: null,
            url: '',
        };
        fake.setSnapshot({ checks: [running], files: ['src/index.ts'] });
        await engine.reconcile('1:2', fake.gateway);
        now = 60_000;
        await engine.reconcile('1:2', fake.gateway);
        assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'failure');

        const policyError = new Error('policy unavailable');
        now = 70_000;
        await assert.rejects(
            engine.reconcile('1:2', { ...fake.gateway, policy: () => Promise.reject(policyError) }),
            (caught: unknown) => caught === policyError,
        );
        assert.equal(store.get('1:2')?.signature, null);
        const rateLimit = Object.assign(new Error('snapshot rate limited'), { status: 429 });
        await assert.rejects(
            engine.reconcile('1:2', { ...fake.gateway, snapshot: () => Promise.reject(rateLimit) }),
            (caught: unknown) => caught === rateLimit,
        );
        assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');
        close();
        const reopened = new Store(path);
        t.after(() => reopened.close());
        const restarted = new Engine(reopened, () => now);

        now = 100_000;
        const checks = [{ ...running, status: 'in_progress', attempt: work === 'new-attempt' ? '100:2' : '100:1' }];
        fake.setSnapshot({ checks, files: ['src/index.ts'] });
        if (work === 'missing') {
            fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [{ name: 'security' }] });
        }
        const fresh = work !== 'duplicate';
        assert.equal(await restarted.reconcile('1:2', fake.gateway), fresh ? 160_000 : undefined);
        assert.equal(reopened.get('1:2')?.startedAt, fresh ? 100_000 : 0);
        assert.equal(reopened.get('1:2')?.ciDeadline, fresh ? 160_000 : 60_000);
        assert.equal(
            (JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state,
            fresh ? 'pending' : 'failure',
        );

        now = 120_000;
        assert.equal(await restarted.reconcile('1:2', fake.gateway), fresh ? 160_000 : undefined);
        assert.equal(reopened.get('1:2')?.startedAt, fresh ? 100_000 : 0);
        if (fresh) {
            // Once fresh work has consumed the terminal history, more CI in the
            // same pending cycle must not extend its timeout again.
            fake.setSnapshot({
                checks: [...checks, { ...running, key: 'head:lint', name: 'lint' }],
                files: ['src/index.ts'],
            });
            assert.equal(await restarted.reconcile('1:2', fake.gateway), 160_000);
            assert.equal(reopened.get('1:2')?.startedAt, 100_000);
            now = 160_000;
            assert.equal(await restarted.reconcile('1:2', fake.gateway), undefined);
            assert.equal((JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state, 'failure');
        }
    });
}

for (const terminal of ['success', 'failure'] as const) {
    void test(`fresh CI after ${terminal} re-enters settling with a new timeout across restart`, async (t) => {
        const { store, path, close } = fixture(t);
        let now = 0;
        const engine = new Engine(store, () => now);
        const fake = fakeGateway();
        fake.setPolicy({ timeoutSeconds: 60 });
        const build = {
            key: 'head:build',
            attempt: '100:1',
            name: 'build',
            appId: 1,
            status: 'completed',
            conclusion: 'success',
            url: '',
        };
        fake.setSnapshot({
            checks: [{ ...build, status: terminal === 'failure' ? 'in_progress' : 'completed' }],
            files: ['src/index.ts'],
        });
        await engine.reconcile('1:2', fake.gateway);
        now = 60_000;
        await engine.reconcile('1:2', fake.gateway);
        assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, terminal);

        now = 100_000;
        fake.setSnapshot({ checks: [build, { ...build, key: 'head:lint', name: 'lint' }], files: ['src/index.ts'] });
        assert.equal(await engine.reconcile('1:2', fake.gateway), 110_000);
        assert.deepEqual(JSON.parse(store.get('1:2')?.signature ?? 'null'), {
            state: 'pending',
            summary: 'Waiting for additional CI runs to appear.',
        });
        close();
        const reopened = new Store(path);
        t.after(() => reopened.close());

        now = 105_000;
        fake.setSnapshot({
            checks: [{ ...build, attempt: '100:2', status: 'in_progress', conclusion: null }],
            files: ['src/index.ts'],
        });
        const restarted = new Engine(reopened, () => now);
        assert.equal(await restarted.reconcile('1:2', fake.gateway), 165_000);
        assert.equal(reopened.get('1:2')?.startedAt, 105_000);
        assert.equal((JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');
        now = 120_000;
        assert.equal(await restarted.reconcile('1:2', fake.gateway), 165_000);
        assert.equal(reopened.get('1:2')?.startedAt, 105_000);
    });
}

void test('legacy success retains non-waiting history through error recovery before observing new CI', async (t) => {
    const { store } = fixture(t);
    store.put({ ...target(), checkId: 10, signature: JSON.stringify({ state: 'success', summary: 'CI passed.' }) });
    let now = 100_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [{ name: 'security' }] });
    await assert.rejects(
        engine.reconcile('1:2', { ...fake.gateway, snapshot: () => Promise.reject(new Error('snapshot unavailable')) }),
        /snapshot unavailable/u,
    );
    assert.equal(store.get('1:2')?.signature, null);
    now = 110_000;
    assert.equal(await engine.reconcile('1:2', fake.gateway), 170_000);
    assert.equal(store.get('1:2')?.startedAt, 110_000);
    assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');
});

void test('deduplicated CI failures retain terminal history for later attempts across restart', async (t) => {
    const { store, path, close } = fixture(t);
    let now = 0;
    const fake = fakeGateway();
    fake.setPolicy({ timeoutSeconds: 60 });
    const build = { key: 'head:build', name: 'build', appId: 1, status: 'completed', conclusion: 'failure', url: '' };
    const lint = {
        key: 'head:lint',
        name: 'lint',
        appId: 1,
        status: 'in_progress',
        conclusion: null,
        attempt: '100:1',
        url: '',
    };
    fake.setSnapshot({ checks: [build, lint], files: ['src/index.ts'] });
    const engine = new Engine(store, () => now);
    await engine.reconcile('1:2', fake.gateway);
    const original = store.get('1:2');
    assert.ok(original);
    assert.deepEqual(JSON.parse(original.signature ?? 'null'), { state: 'failure', summary: 'build: failure' });
    const publications = fake.calls.filter((call) => call.startsWith('publish:'));

    now = 100_000;
    fake.setSnapshot({ checks: [build, { ...lint, attempt: '100:2' }], files: ['src/index.ts'] });
    assert.equal(await engine.reconcile('1:2', fake.gateway), 160_000);
    assert.equal(store.get('1:2')?.startedAt, 100_000);
    assert.equal(store.get('1:2')?.signature, original.signature);
    assert.deepEqual(
        fake.calls.filter((call) => call.startsWith('publish:')),
        publications,
    );
    close();
    const reopened = new Store(path);
    t.after(() => reopened.close());
    const restarted = new Engine(reopened, () => now);

    now = 200_000;
    fake.setSnapshot({ checks: [build, { ...lint, attempt: '100:3' }], files: ['src/index.ts'] });
    assert.equal(await restarted.reconcile('1:2', fake.gateway), 260_000);
    assert.equal(reopened.get('1:2')?.startedAt, 200_000);
    assert.equal(reopened.get('1:2')?.signature, original.signature);
    assert.deepEqual(
        fake.calls.filter((call) => call.startsWith('publish:')),
        publications,
    );

    now = 205_000;
    fake.setSnapshot({
        checks: [
            { ...build, conclusion: 'success' },
            { ...lint, attempt: '100:3' },
        ],
        files: ['src/index.ts'],
    });
    assert.equal(await restarted.reconcile('1:2', fake.gateway), 260_000);
    assert.equal(reopened.get('1:2')?.startedAt, 200_000);
    assert.equal((JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');
    now = 230_000;
    assert.equal(await restarted.reconcile('1:2', fake.gateway), 260_000);
    now = 260_000;
    assert.equal(await restarted.reconcile('1:2', fake.gateway), undefined);
    assert.equal((JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state, 'failure');
    assert.equal(reopened.get('1:2')?.startedAt, 200_000);
});

for (const change of ['different-check', 'new-attempt', 'status-only', 'unrelated-completion'] as const) {
    void test(`timed-out CI distinguishes ${change} from duplicate pending work`, async (t) => {
        const { store } = fixture(t);
        let now = 0;
        const engine = new Engine(store, () => now);
        const fake = fakeGateway();
        fake.setPolicy({ timeoutSeconds: 60 });
        const running = {
            key: 'head:build',
            attempt: '100:1',
            name: 'build',
            appId: 1,
            status: 'queued',
            conclusion: null,
            url: '',
        };
        fake.setSnapshot({ checks: [running], files: ['src/index.ts'] });
        await engine.reconcile('1:2', fake.gateway);
        now = 60_000;
        assert.equal(await engine.reconcile('1:2', fake.gateway), undefined);
        assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'failure');

        now = 100_000;
        const next = { ...running };
        if (change === 'different-check') {
            next.key = 'head:test';
            next.name = 'test';
        } else if (change === 'new-attempt') {
            next.attempt = '100:2';
        } else if (change === 'status-only') {
            next.status = 'in_progress';
        }
        const checks: Snapshot['checks'] = [next];
        if (change === 'unrelated-completion') {
            checks.push({ ...running, key: 'head:lint', status: 'completed', conclusion: 'success' });
        }
        fake.setSnapshot({ checks, files: ['src/index.ts'] });
        const fresh = change === 'different-check' || change === 'new-attempt';
        assert.equal(await engine.reconcile('1:2', fake.gateway), fresh ? 160_000 : undefined);
        assert.equal(store.get('1:2')?.startedAt, fresh ? 100_000 : 0);
        assert.equal(
            (JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state,
            fresh ? 'pending' : 'failure',
        );

        now = 120_000;
        engine.invalidateSnapshot('1:2');
        assert.equal(await engine.reconcile('1:2', fake.gateway), fresh ? 160_000 : undefined);
        assert.equal(store.get('1:2')?.startedAt, fresh ? 100_000 : 0);
    });
}

for (const change of ['new-name', 'app-id', 'excluded-path', 'ignored-path', 'satisfied', 'duplicate'] as const) {
    void test(`timed-out missing requirements handle ${change} policy changes without changing the snapshot`, async (t) => {
        const { store } = fixture(t);
        let now = 0;
        const engine = new Engine(store, () => now);
        const fake = fakeGateway();
        const original = { name: 'missing-build', appId: 1 };
        fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [original] });
        await engine.reconcile('1:2', fake.gateway);
        now = 60_000;
        assert.equal(await engine.reconcile('1:2', fake.gateway), undefined);
        assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'failure');
        const hash = store.get('1:2')?.snapshotHash;

        const requirements: Policy['requiredChecks'] = [original];
        if (change === 'app-id') {
            requirements[0] = { ...original, appId: 2 };
        } else if (change === 'excluded-path') {
            requirements.push({ name: 'security', paths: ['docs/**'] });
        } else if (change === 'ignored-path') {
            requirements.push({ name: 'security', paths: ['src/**'], ignorePaths: ['src/**'] });
        } else if (change === 'satisfied') {
            requirements.push({ name: 'build', appId: 1 });
        } else if (change === 'duplicate') {
            requirements.push(original);
        } else {
            requirements.push({ name: 'security', appId: 2, paths: ['src/**'] });
        }
        fake.setPolicy({ timeoutSeconds: 60, requiredChecks: requirements });
        now = 100_000;
        const fresh = change === 'new-name' || change === 'app-id';
        assert.equal(await engine.reconcile('1:2', fake.gateway), fresh ? 160_000 : undefined);
        assert.equal(store.get('1:2')?.snapshotHash, hash);
        assert.equal(store.get('1:2')?.startedAt, fresh ? 100_000 : 0);
        assert.equal(
            (JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state,
            fresh ? 'pending' : 'failure',
        );
        now = 120_000;
        assert.equal(await engine.reconcile('1:2', fake.gateway), fresh ? 160_000 : undefined);
        assert.equal(store.get('1:2')?.startedAt, fresh ? 100_000 : 0);
    });
}

for (const missing of [false, true]) {
    for (const restoredAt of [59_999, 60_000, 100_000]) {
        void test(`legacy ${missing ? 'missing' : 'running'} CI keeps its original deadline at ${restoredAt} after restart`, async (t) => {
            const { store, path, close } = fixture(t);
            let now = 0;
            const fake = fakeGateway();
            fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [{ name: 'build' }] });
            fake.setSnapshot({
                checks: missing
                    ? []
                    : [
                          {
                              key: 'head:build',
                              name: 'build',
                              appId: 1,
                              status: 'in_progress',
                              conclusion: null,
                              url: '',
                          },
                      ],
                files: ['src/index.ts'],
            });
            const engine = new Engine(store, () => now);
            await engine.reconcile('1:2', fake.gateway);
            now = restoredAt;
            await engine.reconcile('1:2', fake.gateway);
            const legacy = store.get('1:2');
            assert.ok(legacy);
            delete legacy.ciTerminalState;
            delete legacy.ciWaiting;
            delete legacy.ciDeadline;
            delete legacy.pendingChecks;
            store.put(legacy);
            close();
            const reopened = new Store(path);
            t.after(() => reopened.close());
            const publications = fake.calls.filter((call) => call.startsWith('publish:'));

            const restarted = new Engine(reopened, () => now);
            const deadline = restoredAt < 60_000 ? 60_000 : undefined;
            assert.equal(await restarted.reconcile('1:2', fake.gateway), deadline);
            assert.equal(reopened.get('1:2')?.startedAt, 0);
            assert.equal(reopened.get('1:2')?.ciDeadline, 60_000);
            assert.equal(
                (JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state,
                restoredAt < 60_000 ? 'pending' : 'failure',
            );
            assert.deepEqual(
                fake.calls.filter((call) => call.startsWith('publish:')),
                publications,
            );
            assert.equal(await restarted.reconcile('1:2', fake.gateway), deadline);
            assert.equal(reopened.get('1:2')?.startedAt, 0);
        });
    }
}

for (const work of ['running', 'missing', 'unchanged'] as const) {
    void test(`legacy success handles ${work} CI after restart without inheriting an expired timeout`, async (t) => {
        const { store, path, close } = fixture(t);
        let now = 0;
        const fake = fakeGateway();
        fake.setPolicy({ timeoutSeconds: 60 });
        const engine = new Engine(store, () => now);
        await engine.reconcile('1:2', fake.gateway);
        now = 10_000;
        await engine.reconcile('1:2', fake.gateway);
        const legacy = store.get('1:2');
        assert.ok(legacy);
        assert.equal((JSON.parse(legacy.signature ?? 'null') as Outcome).state, 'success');
        delete legacy.ciTerminalState;
        delete legacy.ciWaiting;
        delete legacy.ciDeadline;
        delete legacy.pendingChecks;
        store.put(legacy);
        close();
        const reopened = new Store(path);
        t.after(() => reopened.close());

        now = 100_000;
        if (work === 'running') {
            fake.setSnapshot({
                checks: [
                    { key: 'head:build', name: 'build', appId: 1, status: 'in_progress', conclusion: null, url: '' },
                ],
                files: ['src/index.ts'],
            });
        } else if (work === 'missing') {
            fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [{ name: 'security' }] });
        }
        const restarted = new Engine(reopened, () => now);
        const pending = work !== 'unchanged';
        assert.equal(await restarted.reconcile('1:2', fake.gateway), pending ? 160_000 : undefined);
        assert.equal(reopened.get('1:2')?.startedAt, pending ? 100_000 : 0);
        assert.equal(
            (JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state,
            pending ? 'pending' : 'success',
        );
        if (work === 'missing') {
            assert.equal(reopened.get('1:2')?.snapshotHash, legacy.snapshotHash);
        }

        now = 159_999;
        assert.equal(await restarted.reconcile('1:2', fake.gateway), pending ? 160_000 : undefined);
        assert.equal(reopened.get('1:2')?.startedAt, pending ? 100_000 : 0);
        now = 160_000;
        assert.equal(await restarted.reconcile('1:2', fake.gateway), undefined);
        assert.equal(
            (JSON.parse(reopened.get('1:2')?.signature ?? 'null') as Outcome).state,
            pending ? 'failure' : 'success',
        );
        assert.equal(reopened.get('1:2')?.startedAt, pending ? 100_000 : 0);
    });
}

void test('policy-induced pending CI restarts timeout without changing the checks snapshot', async (t) => {
    const { store } = fixture(t);
    let now = 0;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ timeoutSeconds: 60 });
    await engine.reconcile('1:2', fake.gateway);
    now = 10_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'success');
    const hash = store.get('1:2')?.snapshotHash;

    now = 100_000;
    fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [{ name: 'new-required' }] });
    assert.equal(await engine.reconcile('1:2', fake.gateway), 160_000);
    assert.equal(store.get('1:2')?.snapshotHash, hash);
    assert.equal(store.get('1:2')?.startedAt, 100_000);
    assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');
    now = 120_000;
    assert.equal(await engine.reconcile('1:2', fake.gateway), 160_000);
});

void test('pending evaluation returns an elapsed deadline when the final PR read crosses the timeout', async (t) => {
    const { store } = fixture(t);
    let now = 59_999;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ timeoutSeconds: 60, requiredChecks: [{ name: 'missing' }] });
    // Model API latency after evaluation, not a different policy or snapshot.
    const readPull = fake.gateway.pull.bind(fake.gateway);
    let pullReads = 0;
    t.mock.method(fake.gateway, 'pull', (...args: Parameters<Gateway['pull']>) => {
        pullReads += 1;
        if (pullReads === 2) {
            now = 60_001;
        }
        return readPull(...args);
    });
    assert.equal(await engine.reconcile('1:2', fake.gateway), 60_000);
    assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'pending');
    assert.equal(await engine.reconcile('1:2', fake.gateway), undefined);
    assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'failure');
});

void test('unchanged CI notifications preserve settling and do not republish', async (t) => {
    const { store } = fixture(t);
    let now = 1_000;
    const engine = new Engine(store, () => now);
    const { calls, gateway } = fakeGateway();

    assert.equal(await engine.reconcile('1:2', gateway), 11_000);
    const published = calls.filter((call) => call.startsWith('publish:')).length;
    now = 5_000;
    engine.invalidateSnapshot('1:2');
    assert.equal(await engine.reconcile('1:2', gateway), 11_000);
    assert.equal(store.get('1:2')?.activityAt, 1_000);
    assert.equal(calls.filter((call) => call.startsWith('publish:')).length, published);
});

void test('closed targets retry check cancellation and finalize only after it succeeds', async (t) => {
    const { store } = fixture(t);
    const engine = new Engine(store);
    const { gateway, setPull, calls } = fakeGateway();
    store.put({ ...target(), closed: true, checkId: 10 });
    setPull({ closed: true });
    const error = new Error('Check cancellation failed');
    t.mock.method(gateway, 'cancelPendingChecks', () => Promise.reject(error), { times: 1 });

    await assert.rejects(engine.reconcile('1:2', gateway), error);
    assert.equal(store.get('1:2')?.closedChecksFinalized, undefined);
    await engine.reconcile('1:2', gateway);
    assert.equal(store.get('1:2')?.closedChecksFinalized, true);
    await engine.reconcile('1:2', gateway);
    assert.deepEqual(calls, ['pull', 'pull', 'cancelPendingChecks']);
});

void test('reopening a pull request invalidates an in-flight cancellation', async (t) => {
    const { store } = fixture(t);
    const engine = new Engine(store);
    const { gateway, setPull } = fakeGateway();
    const cancellation = deferred<() => boolean>();
    const resume = deferred<undefined>();
    setPull({ closed: true });
    t.mock.method(gateway, 'cancelPendingChecks', async (_target: Target, stillClosed: () => boolean) => {
        cancellation.resolve(stillClosed);
        await resume.promise;
        assert.equal(stillClosed(), false);
    });

    const reconcile = engine.reconcile('1:2', gateway);
    const stillClosed = await cancellation.promise;
    assert.equal(stillClosed(), true);
    engine.invalidate('1:2');
    resume.resolve(undefined);
    await reconcile;
    assert.equal(store.get('1:2')?.closed, false);
    assert.equal(store.get('1:2')?.closedChecksFinalized, false);
});

void test('generation invalidation during an awaited snapshot suppresses stale success', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    const held = deferred<Snapshot>();
    const entered = deferred<undefined>();
    const gateway = {
        ...fake.gateway,
        snapshot(): Promise<Snapshot> {
            entered.resolve(undefined);
            return held.promise;
        },
    };
    const running = engine.reconcile('1:2', gateway);
    await entered.promise;
    engine.invalidate('1:2');
    held.resolve({
        checks: [{ key: 'head:build', name: 'build', appId: 1, status: 'completed', conclusion: 'success', url: '' }],
        files: ['src/index.ts'],
    });
    await running;
    assert.deepEqual(
        fake.calls.filter((call) => call.startsWith('publish:')),
        ['publish:pending'],
    );
    assert.equal(store.get('1:2')?.generation, 1);
    assert.equal(store.get('1:2')?.signature, null);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(fake.calls.filter((call) => call === 'publish:success').length, 0);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(fake.calls.filter((call) => call === 'publish:success').length, 1);
});

for (const scope of ['repository', 'installation'] as const) {
    void test(`${scope} retirement during a snapshot stops publication and approval`, async (t) => {
        const { store } = fixture(t);
        const engine = new Engine(store, () => 20_000);
        const fake = fakeGateway();
        fake.setPolicy({ approve: true });
        const held = deferred<Snapshot>();
        const entered = deferred<undefined>();
        const gateway: Gateway = {
            ...fake.gateway,
            snapshot(): Promise<Snapshot> {
                entered.resolve(undefined);
                return held.promise;
            },
        };
        const running = engine.reconcile('1:2', gateway);
        await entered.promise;
        if (scope === 'repository') {
            store.retireRepository(2, 1);
        } else {
            store.retireInstallation(2);
        }
        assert.equal(store.get('1:2')?.generation, 1);
        assert.equal(store.get('1:2')?.closed, true);
        assert.equal(store.canAccess(2, 1), false);
        held.resolve({
            checks: [
                { key: 'head:build', name: 'build', appId: 1, status: 'completed', conclusion: 'success', url: '' },
            ],
            files: ['src/index.ts'],
        });
        await running;
        assert.equal(fake.calls.includes('publish:success'), false);
        assert.equal(fake.calls.includes('approve'), false);
        const callsAfterRetirement = fake.calls.length;
        await engine.reconcile('1:2', fake.gateway);
        assert.equal(fake.calls.length, callsAfterRetirement);
    });
}

void test('a denied access record prevents API calls and remains denied after restart', async (t) => {
    const { store, path, close } = fixture(t);
    const fake = fakeGateway();
    store.retireRepository(2, 1);
    await new Engine(store, () => 20_000).reconcile('1:2', fake.gateway);
    assert.deepEqual(fake.calls, []);
    close();
    const reopened = new Store(path);
    t.after(() => reopened.close());
    assert.equal(reopened.canAccess(2, 1), false);
    assert.equal(reopened.get('1:2')?.closed, true);
    await new Engine(reopened, () => 20_000).reconcile('1:2', fake.gateway);
    assert.deepEqual(fake.calls, []);
});

void test('a revision change during evaluation cannot publish success for the old head', async (t) => {
    const { store } = fixture(t);
    const engine = new Engine(store, () => 20_000);
    const fake = fakeGateway();
    let reads = 0;
    const gateway = {
        ...fake.gateway,
        pull(): Promise<Pull> {
            reads += 1;
            return Promise.resolve({
                headSha: reads === 1 ? 'head' : 'new-head',
                baseSha: 'base',
                mergeSha: null,
                draft: false,
                closed: false,
                changedFiles: 1,
            });
        },
    };
    await engine.reconcile('1:2', gateway);
    assert.equal(reads, 2);
    assert.equal(fake.calls.filter((call) => call === 'publish:success').length, 0);
    assert.equal(store.get('1:2')?.headSha, 'head');
});

void test('a review returned after invalidation is retained so the next pass can dismiss it', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ approve: true });
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    const entered = deferred<undefined>();
    const held = deferred<number>();
    const gateway = {
        ...fake.gateway,
        approve(): Promise<number> {
            entered.resolve(undefined);
            return held.promise;
        },
    };
    const running = engine.reconcile('1:2', gateway);
    await entered.promise;
    engine.invalidate('1:2');
    held.resolve(33);
    await running;
    assert.equal(store.get('1:2')?.reviewId, 33);
    const dismissesBeforeRecovery = fake.calls.filter((call) => call === 'dismiss').length;
    await engine.reconcile('1:2', fake.gateway);
    assert.ok(fake.calls.filter((call) => call === 'dismiss').length > dismissesBeforeRecovery);
    assert.equal(store.get('1:2')?.reviewId, null);
});

void test('invalidating a terminal gate republishes pending and resets its timeout clock', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(
        store.get('1:2')?.signature,
        JSON.stringify({ state: 'success', summary: 'All 1 current checks passed.\nbuild: success' }),
    );
    engine.invalidate('1:2');
    const invalidated = store.get('1:2');
    assert.equal(invalidated?.signature, null);
    assert.equal(invalidated.startedAt, now);
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(fake.calls.at(-1), 'publish:pending');
    assert.equal(fake.calls.filter((call) => call === 'publish:pending').length, 4);
    assert.equal(fake.calls.filter((call) => call === 'publish:success').length, 1);
});

void test('an invalidated pending publish cannot persist its returned check ID', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(store.get('1:2')?.checkId, 10);
    engine.invalidate('1:2');
    const entered = deferred<undefined>();
    const held = deferred<number>();
    const gateway: Gateway = {
        ...fake.gateway,
        publish(target, state, summary): Promise<number> {
            if (state === 'pending') {
                entered.resolve(undefined);
                return held.promise;
            }
            return fake.gateway.publish(target, state, summary);
        },
    };
    const running = engine.reconcile('1:2', gateway);
    await entered.promise;
    engine.invalidate('1:2');
    held.resolve(11);
    await running;
    assert.equal(store.get('1:2')?.checkId, 10);
    assert.equal(store.get('1:2')?.signature, null);
});

void test('review is opt-in and is dismissed for draft, failed, or opted-out gates', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    const approve = t.mock.method(fake.gateway, 'approve');
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(fake.calls.includes('approve'), false);
    fake.setPolicy({ approve: true });
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(store.get('1:2')?.reviewId, 20);
    assert.equal(approve.mock.calls[0]?.arguments[1], true);
    let dismisses = fake.calls.filter((call) => call === 'dismiss').length;
    fake.setPull({ draft: true });
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(store.get('1:2')?.reviewId, null);
    assert.ok(fake.calls.filter((call) => call === 'dismiss').length > dismisses);
    fake.setPull({ draft: false });
    fake.setPolicy({ approve: true, commentOnApproval: false });
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(fake.calls.filter((call) => call === 'approve').length, 2);
    assert.equal(approve.mock.calls[1]?.arguments[1], false);
    fake.setSnapshot({
        checks: [{ key: 'head:build', name: 'build', appId: 1, status: 'completed', conclusion: 'failure', url: '' }],
        files: ['src/index.ts'],
    });
    dismisses = fake.calls.filter((call) => call === 'dismiss').length;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(store.get('1:2')?.reviewId, null);
    assert.ok(fake.calls.filter((call) => call === 'dismiss').length > dismisses);
    fake.setSnapshot({
        checks: [{ key: 'head:build', name: 'build', appId: 1, status: 'completed', conclusion: 'success', url: '' }],
        files: ['src/index.ts'],
    });
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(store.get('1:2')?.reviewId, 20);
    dismisses = fake.calls.filter((call) => call === 'dismiss').length;
    fake.setPolicy({ approve: false });
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(store.get('1:2')?.reviewId, null);
    assert.ok(fake.calls.filter((call) => call === 'dismiss').length > dismisses);
});

void test('an evaluation error revokes an existing approval while publishing failure', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ approve: true });
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    assert.equal(store.get('1:2')?.reviewId, 20);
    const failing = {
        ...fake.gateway,
        policy: (): Promise<Policy> => Promise.reject(new Error('Policy API unavailable')),
    };
    const dismisses = fake.calls.filter((call) => call === 'dismiss').length;
    await assert.rejects(engine.reconcile('1:2', failing), /Policy API unavailable/u);
    assert.ok(fake.calls.includes('publish:failure'));
    assert.ok(fake.calls.filter((call) => call === 'dismiss').length > dismisses);
    assert.equal(store.get('1:2')?.reviewId, null);
});

for (const recorded of [false, true]) {
    for (const rateLimited of [false, true]) {
        void test(`discovery-reset targets revoke ${recorded ? 'recorded' : 'unrecorded'} approvals before ${rateLimited ? 'rate-limited' : 'failed'} check creation`, async (t) => {
            const { store } = fixture(t);
            // Discovery has already persisted the changed revision and reset its check state.
            store.put({
                ...target(),
                headSha: 'new-head',
                baseSha: 'new-base',
                generation: 1,
                reviewId: recorded ? 20 : null,
            });
            const fake = fakeGateway();
            fake.setPull({ headSha: 'new-head', baseSha: 'new-base' });
            let approved = true;
            let approvedAtCreate: boolean | undefined;
            const error = Object.assign(
                new Error('check creation failed'),
                rateLimited
                    ? {
                          status: 429,
                          response: { headers: { 'retry-after': '30' } },
                      }
                    : {},
            );
            const gateway: Gateway = {
                ...fake.gateway,
                dismiss: () => {
                    approved = false;
                    return Promise.resolve();
                },
                create: () => {
                    approvedAtCreate = approved;
                    return Promise.reject(error);
                },
            };

            await assert.rejects(new Engine(store).reconcile('1:2', gateway), (caught: unknown) => caught === error);
            assert.equal(approvedAtCreate, false, 'revoke remote approval before the replacement check request');
            assert.equal(approved, false);
            assert.equal(store.get('1:2')?.reviewId, null);
            assert.equal(store.get('1:2')?.checkId, null);
        });
    }
}

void test('failed approval dismissal blocks replacement creation and remains retryable', async (t) => {
    const { store } = fixture(t);
    store.put({ ...target(), reviewId: 20 });
    const fake = fakeGateway();
    let creates = 0;
    const error = new Error('dismissal failed');
    const gateway: Gateway = {
        ...fake.gateway,
        dismiss: () => Promise.reject(error),
        create: () => {
            creates += 1;
            return Promise.resolve(10);
        },
    };
    const engine = new Engine(store, () => 1_000);
    await assert.rejects(engine.reconcile('1:2', gateway), (caught: unknown) => caught === error);
    assert.equal(creates, 0);
    assert.equal(store.get('1:2')?.reviewId, 20);
    assert.equal(store.get('1:2')?.checkId, null);

    assert.equal(await engine.reconcile('1:2', fake.gateway), 11_000);
    assert.equal(store.get('1:2')?.reviewId, null);
    assert.equal(store.get('1:2')?.checkId, 10);
});

void test(
    'invalidation during pre-creation dismissal suppresses stale check creation and writes',
    { timeout: 5_000 },
    async (t) => {
        const { store } = fixture(t);
        store.put({ ...target(), reviewId: 20 });
        const fake = fakeGateway();
        const entered = deferred<undefined>();
        const resume = deferred<undefined>();
        let creates = 0;
        const gateway: Gateway = {
            ...fake.gateway,
            dismiss: async () => {
                entered.resolve(undefined);
                await resume.promise;
            },
            create: () => {
                creates += 1;
                return Promise.resolve(10);
            },
        };
        const running = new Engine(store).reconcile('1:2', gateway);
        await entered.promise;
        const newer = { ...target(), generation: 1, checkId: 11, reviewId: 21 };
        store.put(newer);
        resume.resolve(undefined);
        assert.equal(await running, undefined);
        assert.equal(creates, 0);
        assert.deepEqual(store.get('1:2'), newer);
    },
);

void test('evaluation failure revokes approval even when failure-check publication fails', async (t) => {
    const { store } = fixture(t);
    store.put({
        ...target(),
        checkId: 10,
        reviewId: 20,
        signature: JSON.stringify({ state: 'success', summary: 'Previous revision passed.' }),
    });
    const fake = fakeGateway();
    let approved = true;
    let approvedAtPublish: boolean | undefined;
    const error = new Error('failure publication failed');
    const gateway: Gateway = {
        ...fake.gateway,
        policy: () => Promise.reject(new Error('policy unavailable')),
        dismiss: () => {
            approved = false;
            return Promise.resolve();
        },
        publish: () => {
            approvedAtPublish = approved;
            return Promise.reject(error);
        },
    };

    await assert.rejects(new Engine(store).reconcile('1:2', gateway), (caught: unknown) => caught === error);
    assert.equal(approvedAtPublish, false);
    assert.equal(approved, false);
    assert.equal(store.get('1:2')?.reviewId, null);
    assert.equal(store.get('1:2')?.checkId, 10);
});

void test('evaluation failure publishes failure despite repeated dismissal errors and retains approval for retry', async (t) => {
    const { store } = fixture(t);
    store.put({
        ...target(),
        checkId: 10,
        reviewId: 20,
        signature: JSON.stringify({ state: 'success', summary: 'CI passed.' }),
    });
    const fake = fakeGateway();
    const error = new Error('dismissal unavailable');
    let approved = true;
    let remoteState = 'success';
    let dismissalFails = true;
    const gateway: Gateway = {
        ...fake.gateway,
        policy: () => Promise.reject(new Error('policy unavailable')),
        dismiss: (current) => {
            if (dismissalFails) {
                assert.equal(current.reviewId, 20);
                return Promise.reject(error);
            }
            approved = false;
            return Promise.resolve();
        },
        publish: (current, state) => {
            assert.equal(current.checkId, 10);
            remoteState = state;
            return Promise.resolve(10);
        },
    };
    const engine = new Engine(store, () => 1_000);

    for (let attempt = 0; attempt < 2; attempt += 1) {
        remoteState = 'success';
        await assert.rejects(engine.reconcile('1:2', gateway), (caught: unknown) => caught === error);
        assert.equal(remoteState, 'failure');
        assert.equal(approved, true);
        assert.equal(store.get('1:2')?.reviewId, 20);
        assert.equal(store.get('1:2')?.signature, null);
    }

    dismissalFails = false;
    await assert.rejects(engine.reconcile('1:2', gateway), /policy unavailable/u);
    assert.equal(remoteState, 'failure');
    assert.equal(approved, false);
    assert.equal(store.get('1:2')?.reviewId, null);
});

void test('rate-limited failure-path dismissal preserves approval and suppresses publication', async (t) => {
    const { store } = fixture(t);
    const original = {
        ...target(),
        checkId: 10,
        reviewId: 20,
        signature: JSON.stringify({ state: 'success', summary: 'CI passed.' }),
    };
    store.put(original);
    const fake = fakeGateway();
    const error = Object.assign(new Error('dismissal rate limited'), { status: 429 });
    const gateway: Gateway = {
        ...fake.gateway,
        policy: () => Promise.reject(new Error('policy unavailable')),
        dismiss: () => Promise.reject(error),
    };

    await assert.rejects(new Engine(store).reconcile('1:2', gateway), (caught: unknown) => caught === error);
    assert.equal(
        fake.calls.some((call) => call.startsWith('publish:')),
        false,
    );
    assert.deepEqual(store.get('1:2'), original);
});

void test('invalidation during failed dismissal suppresses stale failure publication and writes', async (t) => {
    const { store } = fixture(t);
    store.put({
        ...target(),
        checkId: 10,
        reviewId: 20,
        signature: JSON.stringify({ state: 'success', summary: 'CI passed.' }),
    });
    const newer = { ...target(), generation: 1, checkId: 11, reviewId: 21 };
    const fake = fakeGateway();
    const error = new Error('dismissal unavailable');
    const gateway: Gateway = {
        ...fake.gateway,
        policy: () => Promise.reject(new Error('policy unavailable')),
        dismiss: () => {
            store.put(newer);
            return Promise.reject(error);
        },
    };

    await assert.rejects(new Engine(store).reconcile('1:2', gateway), (caught: unknown) => caught === error);
    assert.equal(
        fake.calls.some((call) => call.startsWith('publish:')),
        false,
    );
    assert.deepEqual(store.get('1:2'), newer);
});

for (const rateLimited of [false, true]) {
    void test(`failure publication ${rateLimited ? 'rate limit' : 'error'} propagates after failed dismissal without clearing approval`, async (t) => {
        const { store } = fixture(t);
        const original = {
            ...target(),
            checkId: 10,
            reviewId: 20,
            signature: JSON.stringify({ state: 'success', summary: 'CI passed.' }),
        };
        store.put(original);
        const fake = fakeGateway();
        const error = Object.assign(new Error('failure publication unavailable'), rateLimited ? { status: 429 } : {});
        const gateway: Gateway = {
            ...fake.gateway,
            policy: () => Promise.reject(new Error('policy unavailable')),
            dismiss: () => Promise.reject(new Error('dismissal unavailable')),
            publish: () => Promise.reject(error),
        };

        await assert.rejects(new Engine(store).reconcile('1:2', gateway), (caught: unknown) => caught === error);
        assert.deepEqual(store.get('1:2'), original);
    });
}

for (const replacementExists of [false, true]) {
    void test(`initial pending publication ${replacementExists ? 'recovers' : 'creates'} a check instead of using an obsolete stored ID`, async (t) => {
        const { store } = fixture(t);
        store.put({ ...target(), checkId: 10, reviewId: 20 });
        const fake = fakeGateway();
        // Only the remote check/review API is faked. A write to the missing ID
        // fails as GitHub would, rather than silently accepting stale identity.
        const remoteChecks = new Map<number, string>(replacementExists ? [[11, 'pending']] : []);
        let approved = true;
        const gateway: Gateway = {
            ...fake.gateway,
            dismiss: () => {
                approved = false;
                return Promise.resolve();
            },
            create: () => {
                assert.equal(approved, false, 'revoke approval before recovering the aggregate check');
                if (!remoteChecks.has(11)) {
                    remoteChecks.set(11, 'pending');
                }
                return Promise.resolve(11);
            },
            publish: (current, state) => {
                if (current.checkId === null || !remoteChecks.has(current.checkId)) {
                    return Promise.reject(Object.assign(new Error('check not found'), { status: 404 }));
                }
                remoteChecks.set(current.checkId, state);
                return Promise.resolve(current.checkId);
            },
        };
        let now = 1_000;
        const engine = new Engine(store, () => now);

        assert.equal(await engine.reconcile('1:2', gateway), 11_000);
        assert.equal(store.get('1:2')?.checkId, 11);
        assert.equal(store.get('1:2')?.signatureCheckId, 11);
        assert.equal(store.get('1:2')?.reviewId, null);
        assert.deepEqual([...remoteChecks], [[11, 'pending']]);
        now = 11_000;
        assert.equal(await engine.reconcile('1:2', gateway), undefined);
        assert.deepEqual([...remoteChecks], [[11, 'success']]);
        assert.equal((JSON.parse(store.get('1:2')?.signature ?? 'null') as Outcome).state, 'success');
        await engine.reconcile('1:2', gateway);
        assert.deepEqual([...remoteChecks], [[11, 'success']]);
    });
}

void test('rate-limited check recovery suppresses pending publication to an obsolete stored ID', async (t) => {
    const { store } = fixture(t);
    store.put({ ...target(), checkId: 10, reviewId: 20 });
    const fake = fakeGateway();
    const error = Object.assign(new Error('check recovery rate limited'), { status: 429 });
    const gateway: Gateway = { ...fake.gateway, create: () => Promise.reject(error) };

    await assert.rejects(new Engine(store).reconcile('1:2', gateway), (caught: unknown) => caught === error);
    assert.equal(store.get('1:2')?.checkId, 10);
    assert.equal(store.get('1:2')?.signature, null);
    assert.equal(store.get('1:2')?.reviewId, null);
    assert.equal(
        fake.calls.some((call) => call.startsWith('publish:')),
        false,
    );
});

void test('invalidation during recovery of an obsolete check suppresses stale publication and state writes', async (t) => {
    const { store } = fixture(t);
    store.put({ ...target(), checkId: 10 });
    const newer = { ...target(), generation: 1, checkId: 12, reviewId: 21 };
    const fake = fakeGateway();
    const gateway: Gateway = {
        ...fake.gateway,
        create: () => {
            store.put(newer);
            return Promise.resolve(11);
        },
    };

    assert.equal(await new Engine(store).reconcile('1:2', gateway), undefined);
    assert.equal(
        fake.calls.some((call) => call.startsWith('publish:')),
        false,
    );
    assert.deepEqual(store.get('1:2'), newer);
});

void test('same-revision recovery completes an unrecorded replacement before deduplicating', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    const completed = store.get('1:2');
    assert.ok(completed);
    assert.equal(completed.signatureCheckId, 10);

    // Simulate a remote pending replacement whose ID was lost in a crash.
    const gateway: Gateway = {
        ...fake.gateway,
        create: () => Promise.resolve(11),
    };
    const published = t.mock.method(gateway, 'publish');
    await engine.reconcile('1:2', gateway);
    assert.equal(published.mock.callCount(), 1);
    assert.equal(published.mock.calls[0]?.arguments[0].checkId, 11);
    assert.equal(published.mock.calls[0]?.arguments[1], 'success');
    assert.equal(store.get('1:2')?.checkId, 11);
    assert.equal(store.get('1:2')?.signatureCheckId, 11);
    assert.equal(store.get('1:2')?.signature, completed.signature);

    await engine.reconcile('1:2', gateway);
    assert.equal(published.mock.callCount(), 1, 'the recovered completed check must not be republished');
});

void test('a failed evaluation can publish success again after recovery', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);

    const failing = {
        ...fake.gateway,
        policy: (): Promise<Policy> => Promise.reject(new Error('Policy API unavailable')),
    };
    await assert.rejects(engine.reconcile('1:2', failing), /Policy API unavailable/u);
    const callsAfterFailure = fake.calls.length;

    await engine.reconcile('1:2', fake.gateway);
    assert.ok(fake.calls.slice(callsAfterFailure).includes('publish:success'));
    assert.ok(store.get('1:2')?.signature?.includes('"state":"success"'));
});

void test('an evaluation error checks for an unrecorded remote approval', async (t) => {
    const { store } = fixture(t);
    let now = 20_000;
    const engine = new Engine(store, () => now);
    const fake = fakeGateway();
    fake.setPolicy({ approve: true });
    await engine.reconcile('1:2', fake.gateway);
    now += 11_000;
    await engine.reconcile('1:2', fake.gateway);
    const approved = store.get('1:2');
    assert.ok(approved);
    store.put({ ...approved, reviewId: null });
    const failing = {
        ...fake.gateway,
        policy: (): Promise<Policy> => Promise.reject(new Error('Policy API unavailable')),
    };
    const dismisses = fake.calls.filter((call) => call === 'dismiss').length;
    await assert.rejects(engine.reconcile('1:2', failing), /Policy API unavailable/u);
    assert.ok(fake.calls.filter((call) => call === 'dismiss').length > dismisses);
});

void test('state survives store restart without creating another aggregate check', async (t) => {
    const { store, path, close } = fixture(t);
    let now = 20_000;
    const fake = fakeGateway();
    await new Engine(store, () => now).reconcile('1:2', fake.gateway);
    now += 11_000;
    await new Engine(store, () => now).reconcile('1:2', fake.gateway);
    const saved = store.get('1:2');
    close();
    const restarted = new Store(path);
    t.after(() => restarted.close());
    assert.deepEqual(restarted.get('1:2'), saved);
    await new Engine(restarted, () => now).reconcile('1:2', fake.gateway);
    assert.equal(fake.calls.filter((call) => call === 'create').length, 1);
    assert.equal(fake.calls.filter((call) => call === 'publish:success').length, 1);
});

void test('an exclusive SQLite lock rejects a second process until the owner closes', (t) => {
    const { path, close } = fixture(t);
    const storeUrl = pathToFileURL(join(process.cwd(), 'src/store.ts')).href;
    const script = `import { Store } from ${JSON.stringify(storeUrl)}; const store = new Store(process.argv[1]); store.close();`;
    const attempt = (): SpawnSyncReturns<string> =>
        spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script, path], {
            cwd: process.cwd(),
            encoding: 'utf8',
            timeout: 5_000,
        });
    const blocked = attempt();
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stderr, /SQLITE_BUSY|database is locked/iu);
    close();
    const recovered = attempt();
    assert.equal(recovered.status, 0, recovered.stderr);
});
