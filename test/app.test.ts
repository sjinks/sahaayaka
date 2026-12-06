import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Probot, ProbotOctokit } from 'probot';
import { register } from '../src/app.js';
import { Store } from '../src/store.js';

interface Call {
    path: string;
    method: string;
    body: Record<string, unknown> | null;
    query: URLSearchParams;
}

interface RemoteCheck {
    id: number;
    name: string;
    app: { id: number };
    external_id: string;
    status: 'in_progress' | 'completed';
    conclusion: string | null;
}

async function exerciseApp(
    t: TestContext,
    scenario: 'lifecycle' | 'timeout' | 'closed-startup' | 'settling-installation-change',
): Promise<void> {
    const transferring = scenario === 'settling-installation-change';
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
    const dir = mkdtempSync(join(tmpdir(), 'sahaayaka-app-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(join(dir, 'state.sqlite'));
    let pullState = 'open';
    let baseSha = 'base';
    let status: 'absent' | 'pending' | 'success' | 'failure' = 'absent';
    const checkRuns = new Map<number, RemoteCheck>();
    let nextCheckId = 10;
    const calls: Call[] = [];
    const unexpected: string[] = [];
    let rateLimitNextPull = false;
    let pauseNextPull: (() => Promise<void>) | undefined;
    const readDiscovery = (call: Call): unknown => {
        if (call.path === '/app/installations') {
            if (transferring) {
                return [
                    { id: 3, suspended_at: null },
                    { id: 4, suspended_at: null },
                ];
            }
            return [{ id: 3, suspended_at: null }];
        }
        if (call.path === '/installation/repositories') {
            return {
                total_count: 1,
                repositories: [{ id: 1, name: 'repo', full_name: 'owner/repo', owner: { login: 'owner' } }],
            };
        }
        if (call.path === '/repos/owner/repo/pulls') {
            return pullState === 'open'
                ? [
                      {
                          number: 2,
                          head: { sha: 'head' },
                          base: { sha: 'base', ref: 'main' },
                          merge_commit_sha: null,
                          draft: false,
                      },
                  ]
                : [];
        }
        return undefined;
    };
    const read = (call: Call): unknown => {
        const discovery = readDiscovery(call);
        if (discovery !== undefined) {
            return discovery;
        }
        if (call.path.endsWith('/pulls/2')) {
            return {
                head: { sha: 'head' },
                base: { sha: 'base', ref: 'main' },
                merge_commit_sha: null,
                draft: false,
                state: pullState,
                changed_files: 1,
            };
        }
        if (decodeURIComponent(call.path) === '/repos/owner/repo/contents/.github/sahaayaka.json') {
            return {
                type: 'file',
                encoding: 'base64',
                content: Buffer.from('{"settleSeconds":10}').toString('base64'),
            };
        }
        if (call.path.endsWith('/branches/main')) {
            return { commit: { sha: baseSha } };
        }
        if (call.path.endsWith('/pulls/2/files')) {
            return [{ filename: 'src/main.ts' }];
        }
        if (call.path.endsWith('/actions/runs')) {
            return { total_count: 0, workflow_runs: [] };
        }
        const checkId = /^\/repos\/owner\/repo\/check-runs\/(\d+)$/u.exec(call.path)?.[1];
        if (checkId) {
            return checkRuns.get(Number(checkId));
        }
        if (call.path.endsWith('/check-runs')) {
            const runs = [...checkRuns.values()].toReversed();
            return { total_count: runs.length, check_runs: runs };
        }
        if (call.path.endsWith('/statuses')) {
            return status === 'absent' ? [] : [{ id: 20, context: 'ci', state: status }];
        }
        if (call.path.endsWith('/pulls/2/reviews')) {
            return [];
        }
        if (call.path === '/app') {
            return { slug: 'sahaayaka' };
        }
        return undefined;
    };
    const write = (call: Call): unknown => {
        if (call.path.endsWith('/check-runs') && call.method === 'POST') {
            const run: RemoteCheck = {
                id: nextCheckId++,
                name: String(call.body?.name),
                app: { id: 42 },
                external_id: String(call.body?.external_id),
                status: 'in_progress',
                conclusion: null,
            };
            checkRuns.set(run.id, run);
            return run;
        }
        const checkId = /^\/repos\/owner\/repo\/check-runs\/(\d+)$/u.exec(call.path)?.[1];
        if (checkId && call.method === 'PATCH') {
            const run = checkRuns.get(Number(checkId));
            assert.ok(run);
            if (call.body?.conclusion === null || call.body?.completed_at === null) {
                unexpected.push('GitHub rejects null conclusion or completed_at');
                throw new Error('GitHub rejects null conclusion or completed_at');
            }
            // GitHub does not reset a completed check by PATCHing in_progress.
            if (run.status !== 'completed') {
                run.status = call.body?.status === 'completed' ? 'completed' : 'in_progress';
                run.conclusion = typeof call.body?.conclusion === 'string' ? call.body.conclusion : null;
            }
            return run;
        }
        return undefined;
    };
    const fetch: typeof globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
        const call = { path: url.pathname, method: init?.method ?? 'GET', body, query: url.searchParams };
        calls.push(call);
        if (rateLimitNextPull && call.method === 'GET' && call.path.endsWith('/pulls/2')) {
            rateLimitNextPull = false;
            const response = new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
                status: 403,
                headers: {
                    'content-type': 'application/json',
                    'x-ratelimit-remaining': '0',
                    'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 10),
                },
            });
            Object.defineProperty(response, 'url', { value: url.href });
            return Promise.resolve(response);
        }
        if (
            call.method === 'GET' &&
            decodeURIComponent(call.path) === '/repos/owner/.github/contents/.github/sahaayaka.json'
        ) {
            assert.equal(call.query.has('ref'), false);
            const response = new Response(null, { status: 404 });
            Object.defineProperty(response, 'url', { value: url.href });
            return Promise.resolve(response);
        }
        const data = call.method === 'GET' ? read(call) : write(call);
        if (data === undefined) {
            unexpected.push(`${call.method} ${call.path}`);
            throw new Error(`Unexpected GitHub request: ${call.method} ${call.path}`);
        }
        const response = new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
        Object.defineProperty(response, 'url', { value: url.href });
        if (pauseNextPull && call.method === 'GET' && call.path.endsWith('/pulls/2')) {
            const pause = pauseNextPull;
            pauseNextPull = undefined;
            return pause().then(() => response);
        }
        return Promise.resolve(response);
    };
    const app = new Probot({
        githubToken: 'test',
        Octokit: ProbotOctokit.defaults({ request: { fetch }, throttle: { enabled: false } }),
        logLevel: 'silent',
    });
    await app.ready();
    let limitNewInstallation = transferring;
    if (transferring) {
        status = 'success';
        const auth = app.auth.bind(app);
        // Fail only the new installation's authentication boundary during discovery.
        t.mock.method(app, 'auth', (id?: number) => {
            if (id === 4 && limitNewInstallation) {
                return Promise.reject(
                    Object.assign(new Error('installation rate limited'), {
                        status: 429,
                        response: { headers: { 'retry-after': '30' } },
                    }),
                );
            }
            return auth(id);
        });
    }
    const scheduled = new Map<NodeJS.Timeout, { callback: () => void; at: number }>();
    const timers = {
        setTimeout(callback: () => void, delay = 0): NodeJS.Timeout {
            const handle = { unref: () => undefined } as unknown as NodeJS.Timeout;
            scheduled.set(handle, { callback, at: Date.now() + delay });
            return handle;
        },
        clearTimeout(handle: NodeJS.Timeout | undefined): void {
            if (handle) {
                scheduled.delete(handle);
            }
        },
    } as Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'>;
    if (scenario === 'closed-startup') {
        pullState = 'closed';
        store.put({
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
            checkId: 10,
            reviewId: null,
            signature: null,
            snapshotHash: null,
            closed: true,
        });
        checkRuns.set(10, {
            id: 10,
            name: 'Sahaayaka',
            app: { id: 42 },
            external_id: '1:2:head:base',
            status: 'in_progress',
            conclusion: null,
        });
        nextCheckId = 11;
    }
    const runtime = register(app, store, 42, 10_000, new Set(['owner/repo']), timers);
    const fireDueTimers = (): void => {
        for (const [handle, timer] of scheduled) {
            if (timer.at <= Date.now()) {
                scheduled.delete(handle);
                timer.callback();
            }
        }
    };
    let stopped = false;
    t.after(async () => {
        if (!stopped) {
            await runtime.stop();
        }
    });
    const repository = { id: 1, name: 'repo', owner: { login: 'owner' } };
    const installation = { id: 3 };
    const pullRequest = {
        number: 2,
        head: { sha: 'head' },
        base: { sha: 'base' },
        merge_commit_sha: null,
        draft: false,
    };
    let deliveries = 0;
    const receive = async (
        name: string,
        action: string,
        payload: Record<string, unknown>,
        id?: string,
    ): Promise<string> => {
        const deliveryId = id ?? `delivery-${++deliveries}`;
        await app.receive({
            id: deliveryId,
            name,
            payload: { action, repository, installation, ...payload },
        } as Parameters<Probot['receive']>[0]);
        await runtime.drain();
        return deliveryId;
    };
    const published = (): string[] =>
        calls
            .filter((call) => /\/check-runs\/\d+$/u.test(call.path) && call.method === 'PATCH')
            .map((call) => String(call.body?.conclusion ?? call.body?.status));
    const newestCheck = (): RemoteCheck => {
        const run = [...checkRuns.values()].at(-1);
        assert.ok(run);
        return run;
    };

    if (scenario === 'closed-startup') {
        await runtime.drain();
        assert.equal(store.get('1:2')?.closedChecksFinalized, true);
        assert.equal(checkRuns.get(10)?.conclusion, 'cancelled');
        assert.equal(checkRuns.size, 1);
        assert.deepEqual(unexpected, []);
        const requests = calls.length;
        t.mock.timers.setTime(Date.now() + 300_000);
        fireDueTimers();
        await runtime.drain();
        assert.equal(calls.length, requests, 'startup cleanup must not restart closed-PR polling');
        return;
    }

    if (transferring) {
        await runtime.drain();
        assert.equal(newestCheck().status, 'in_progress');
        assert.ok([...scheduled.values()].some((timer) => timer.at === 10_000));
        const target = store.get('1:2');
        assert.ok(target);
        store.put({ ...target, installationId: 4, generation: target.generation + 1 });
        limitNewInstallation = false;
        const requests = calls.length;
        await receive('workflow_run', 'completed', {
            installation: { id: 4 },
            workflow_run: { head_sha: 'head' },
        });
        assert.equal(calls.length, requests);
        assert.equal(runtime.status().queue.deferred, 1);

        t.mock.timers.setTime(10_000);
        fireDueTimers();
        await runtime.drain();
        assert.equal(calls.length, requests, 'the settling timer must not bypass the new installation cooldown');
        assert.equal(runtime.status().queue.deferred, 1);
        assert.equal(newestCheck().status, 'in_progress');
        t.mock.timers.setTime(29_999);
        fireDueTimers();
        await runtime.drain();
        assert.equal(calls.length, requests);
        t.mock.timers.setTime(30_000);
        fireDueTimers();
        await runtime.drain();
        assert.ok(calls.slice(requests).some((call) => call.path.endsWith('/pulls/2')));
        assert.equal(newestCheck().conclusion, 'success');
        assert.equal(store.get('1:2')?.installationId, 4);
        assert.deepEqual(unexpected, []);
        return;
    }

    if (scenario === 'timeout') {
        status = 'pending';
        await receive('pull_request', 'opened', { pull_request: pullRequest });
        const deadline = store.get('1:2')?.ciDeadline;
        assert.equal(deadline, 3_600_000);
        t.mock.timers.setTime(3_600_000);
        fireDueTimers();
        await runtime.drain();
        assert.equal(newestCheck().conclusion, 'failure');
        assert.equal(store.get('1:2')?.ciWaiting, true);
        const requests = calls.length;
        t.mock.timers.setTime(Date.now() + 119_999);
        fireDueTimers();
        await runtime.drain();
        assert.equal(calls.length, requests);
        t.mock.timers.setTime(Date.now() + 1);
        fireDueTimers();
        await runtime.drain();
        assert.ok(calls.slice(requests).some((call) => call.path.endsWith('/statuses')));
        assert.equal(newestCheck().conclusion, 'failure');
        assert.deepEqual(unexpected, []);
        return;
    }

    const openedId = await receive('pull_request', 'opened', { pull_request: pullRequest });
    assert.equal(store.get('1:2')?.checkId, 10);
    assert.equal(store.get('1:2')?.closed, false);
    assert.equal(published().includes('success'), false);
    assert.equal(published().at(-1), 'in_progress');
    const openedGeneration = store.get('1:2')?.generation;
    const openedCalls = calls.length;
    await receive('pull_request', 'opened', { pull_request: pullRequest }, openedId);
    assert.equal(store.get('1:2')?.generation, openedGeneration);
    assert.equal(calls.length, openedCalls);
    await receive('pull_request', 'opened', {
        pull_request: pullRequest,
        repository: { id: 99, name: 'other', owner: { login: 'owner' } },
    });
    assert.equal(store.get('99:2'), undefined);
    assert.equal(calls.length, openedCalls);

    status = 'success';
    await receive('workflow_run', 'completed', { workflow_run: { head_sha: 'head' } });
    assert.equal(published().at(-1), 'in_progress');
    t.mock.timers.setTime(Date.now() + 9_999);
    fireDueTimers();
    await runtime.drain();
    assert.equal(published().at(-1), 'in_progress');
    t.mock.timers.setTime(Date.now() + 1);
    fireDueTimers();
    await runtime.drain();
    assert.equal(published().at(-1), 'success');
    assert.equal(newestCheck().id, 10);
    assert.equal(newestCheck().status, 'completed');
    assert.equal(newestCheck().conclusion, 'success');

    const beforeSuccessfulPoll = calls.length;
    t.mock.timers.setTime(Date.now() + 299_999);
    fireDueTimers();
    await runtime.drain();
    assert.equal(calls.length, beforeSuccessfulPoll);
    t.mock.timers.setTime(Date.now() + 1);
    fireDueTimers();
    await runtime.drain();
    const successfulPollCalls = calls.slice(beforeSuccessfulPoll);
    assert.deepEqual(
        successfulPollCalls.map((call) => decodeURIComponent(call.path)).sort((a, b) => a.localeCompare(b)),
        [
            '/repos/owner/.github/contents/.github/sahaayaka.json',
            '/repos/owner/repo/actions/runs',
            '/repos/owner/repo/branches/main',
            '/repos/owner/repo/branches/main',
            '/repos/owner/repo/commits/head/check-runs',
            '/repos/owner/repo/commits/head/check-runs',
            '/repos/owner/repo/commits/head/statuses',
            '/repos/owner/repo/contents/.github/sahaayaka.json',
            '/repos/owner/repo/pulls/2',
            '/repos/owner/repo/pulls/2',
            '/repos/owner/repo/pulls/2/files',
            '/repos/owner/repo/pulls/2/reviews',
        ],
    );
    assert.ok(successfulPollCalls.every((call) => call.method === 'GET'));

    const publicationsBeforeRetry = published();
    rateLimitNextPull = true;
    await receive('workflow_run', 'completed', { workflow_run: { head_sha: 'head' } });
    const callsAfterRateLimit = calls.length;
    const retryDeadline = Date.now() + 10_000;
    assert.equal(runtime.status().queue.deferred, 1);
    assert.ok([...scheduled.values()].some((timer) => timer.at === retryDeadline));

    await receive('workflow_run', 'completed', { workflow_run: { head_sha: 'head' } });
    assert.equal(calls.length, callsAfterRateLimit);
    assert.equal(runtime.status().queue.deferred, 1);
    assert.ok([...scheduled.values()].some((timer) => timer.at === retryDeadline));

    const cooledTarget = store.get('1:2');
    assert.ok(cooledTarget);
    store.put({ ...cooledTarget, key: '1:3', pullNumber: 3, headSha: 'other-head' });
    await receive('workflow_run', 'completed', { workflow_run: { head_sha: 'other-head' } });
    assert.equal(
        calls.length,
        callsAfterRateLimit,
        'a fresh webhook entry must respect another target’s installation cooldown',
    );
    assert.equal(runtime.status().queue.deferred, 2);
    store.put({ ...cooledTarget, key: '1:3', pullNumber: 3, closed: true, closedChecksFinalized: true });

    t.mock.timers.setTime(Date.now() + 9_999);
    fireDueTimers();
    await runtime.drain();
    assert.equal(calls.length, callsAfterRateLimit);
    t.mock.timers.setTime(Date.now() + 1);
    fireDueTimers();
    await runtime.drain();
    assert.ok(calls.slice(callsAfterRateLimit).some((call) => call.path.endsWith('/pulls/2')));
    assert.ok(calls.slice(callsAfterRateLimit).some((call) => call.path.endsWith('/pulls/2/reviews')));
    assert.deepEqual(published(), publicationsBeforeRetry);
    assert.equal(newestCheck().conclusion, 'success');

    const generation = store.get('1:2')?.generation;
    const requestCount = calls.length;
    await receive('check_run', 'completed', { check_run: { head_sha: 'head', app: { id: 42 } } });
    assert.equal(store.get('1:2')?.generation, generation);
    assert.equal(calls.length, requestCount);
    await receive('check_suite', 'completed', { check_suite: { head_sha: 'head', app: { id: 42 } } });
    assert.equal(calls.length, requestCount);
    await receive('check_suite', 'rerequested', { check_suite: { head_sha: 'head', app: { id: 42 } } });
    assert.ok(calls.length > requestCount);
    assert.ok((store.get('1:2')?.generation ?? 0) > (generation ?? 0));

    status = 'pending';
    await receive('workflow_run', 'in_progress', { workflow_run: { head_sha: 'head' } });
    assert.equal(published().at(-1), 'in_progress');
    assert.equal(newestCheck().id, 11);
    assert.equal(newestCheck().status, 'in_progress');
    assert.equal(newestCheck().conclusion, null);
    assert.equal(store.get('1:2')?.checkId, 11);
    assert.equal(checkRuns.get(10)?.conclusion, 'success');
    const pendingCalls = calls.length;
    t.mock.timers.setTime(Date.now() + 119_999);
    fireDueTimers();
    await runtime.drain();
    assert.equal(calls.length, pendingCalls);
    t.mock.timers.setTime(Date.now() + 1);
    fireDueTimers();
    await runtime.drain();
    assert.ok(calls.length > pendingCalls);
    const pendingTarget = store.get('1:2');
    assert.ok(pendingTarget);
    store.put({ ...pendingTarget, checkId: 10 });
    await receive('workflow_run', 'in_progress', { workflow_run: { head_sha: 'head' } });
    assert.equal(store.get('1:2')?.checkId, 11);
    assert.equal(checkRuns.size, 2);
    status = 'failure';
    await receive('workflow_run', 'completed', { workflow_run: { head_sha: 'head' } });
    assert.equal(published().at(-1), 'failure');
    assert.equal(newestCheck().id, 11);
    assert.equal(newestCheck().conclusion, 'failure');

    status = 'pending';
    baseSha = 'advanced-base';
    const callsBeforePoll = calls.length;
    t.mock.timers.setTime(Date.now() + 299_999);
    fireDueTimers();
    await runtime.drain();
    assert.equal(calls.length, callsBeforePoll);
    t.mock.timers.tick(1);
    fireDueTimers();
    await runtime.drain();
    assert.equal(newestCheck().id, 12);
    assert.equal(newestCheck().status, 'in_progress');
    assert.equal(newestCheck().external_id, '1:2:head:advanced-base');

    const unfinalizedTarget = store.get('1:2');
    assert.ok(unfinalizedTarget);
    store.put({ ...unfinalizedTarget, closed: true, closedChecksFinalized: false });
    const callsBeforeClosedPoll = calls.length;
    t.mock.timers.tick(120_000);
    fireDueTimers();
    await runtime.drain();
    assert.equal(store.get('1:2')?.closedChecksFinalized, false);
    assert.equal(calls.length, callsBeforeClosedPoll);
    store.put(unfinalizedTarget);

    pullState = 'closed';
    await receive('pull_request', 'closed', { pull_request: pullRequest });
    assert.equal(store.get('1:2')?.closed, true);
    assert.equal(store.get('1:2')?.closedChecksFinalized, true);
    assert.equal(newestCheck().conclusion, 'cancelled');
    assert.equal(checkRuns.get(10)?.conclusion, 'success');
    assert.equal(checkRuns.get(11)?.conclusion, 'failure');
    const closedCalls = calls.length;
    t.mock.timers.setTime(Date.now() + 300_000);
    fireDueTimers();
    await runtime.drain();
    assert.equal(calls.length, closedCalls);

    pullState = 'open';
    status = 'failure';
    await receive('pull_request', 'reopened', { pull_request: pullRequest });
    assert.equal(store.get('1:2')?.closed, false);
    assert.equal(published().at(-1), 'failure');
    assert.equal(newestCheck().id, 13);
    assert.equal(store.get('1:2')?.checkId, 13);
    assert.deepEqual(unexpected, []);

    let releasePull!: () => void;
    let signalPullStarted!: () => void;
    const pullStarted = new Promise<void>((resolve) => {
        signalPullStarted = resolve;
    });
    const pullReleased = new Promise<void>((resolve) => {
        releasePull = resolve;
    });
    pauseNextPull = (): Promise<void> => {
        signalPullStarted();
        return pullReleased;
    };
    await app.receive({
        id: `delivery-${++deliveries}`,
        name: 'workflow_run',
        payload: {
            action: 'completed',
            repository,
            installation,
            workflow_run: { head_sha: 'head' },
        },
    } as Parameters<Probot['receive']>[0]);
    await pullStarted;
    const stopping = runtime.stop();
    releasePull();
    await stopping;
    stopped = true;
    assert.equal(scheduled.size, 0, 'in-flight reconciliation must not schedule timers after shutdown');
}

void test('app reconciles webhook lifecycle and polling without duplicate publications', async (t) => {
    await exerciseApp(t, 'lifecycle');
});

void test('startup finalizes accessible closed PR checks without polling them', async (t) => {
    await exerciseApp(t, 'closed-startup');
});

void test('settling timers retain the current installation cooldown after a target moves', async (t) => {
    await exerciseApp(t, 'settling-installation-change');
});

void test('CI timeout failures continue polling pending checks every two minutes', async (t) => {
    await exerciseApp(t, 'timeout');
});
