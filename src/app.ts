import type { Probot } from 'probot';
import { Engine } from './engine.js';
import { Discovery } from './discovery.js';
import { GitHub } from './github.js';
import { Store } from './store.js';
import { RetryPolicy, quotaRemaining } from './retry.js';
import { type QueueEntry, WorkQueue } from './work-queue.js';
import type { RuntimeStatus } from './runtime-status.js';
import type { Target } from './types.js';

export interface Runtime {
    drain(): Promise<void>;
    stop(): Promise<void>;
    status(): RuntimeStatus;
}

export function register(
    app: Probot,
    store: Store,
    appId: number,
    interval = 30000,
    repositories?: ReadonlySet<string>,
    timers: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> = globalThis,
    concurrency = 4,
): Runtime {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
        throw new Error('Reconciliation concurrency must be an integer between 1 and 16.');
    }
    const engine = new Engine(store);
    const clients = new Map<number, Promise<GitHub>>();
    const retry = new RetryPolicy();
    const pending = new WorkQueue();
    const settlingTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const pollingTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const startedAt = Date.now();
    const reconcileStatus: RuntimeStatus['reconcile'] = {
        succeeded: 0,
        failed: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastDurationMs: null,
    };
    const running = new Map<string, Promise<void>>();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let stopping = false;
    let ready = false;

    function accepts(owner: string, repo: string): boolean {
        return repositories === undefined || repositories.has(`${owner}/${repo}`.toLowerCase());
    }

    function shouldReconcile(target: Target): boolean {
        return (
            (!target.closed || target.closedChecksFinalized !== true) &&
            accepts(target.owner, target.repo) &&
            store.canAccess(target.installationId, target.repositoryId)
        );
    }

    function dueAt(key: string, installationId?: number): number {
        return retry.dueAt(key, installationId);
    }

    function scheduleSettling(key: string, settleAt: number): void {
        const timer = timers.setTimeout(
            () => {
                settlingTimers.delete(key);
                const current = store.get(key);
                if (!stopping && current) {
                    pending.enqueue(key, false, current.installationId, settleAt);
                    // eslint-disable-next-line @typescript-eslint/no-use-before-define
                    startWork();
                }
            },
            Math.max(0, settleAt - Date.now()),
        );
        timer.unref();
        settlingTimers.set(key, timer);
    }

    function schedulePolling(key: string): void {
        const target = store.get(key);
        if (!target || target.closed || !shouldReconcile(target)) {
            return;
        }
        const delay = Math.max(interval, target.ciWaiting === true ? 120_000 : 300_000);
        const timer = timers.setTimeout(() => {
            pollingTimers.delete(key);
            const current = store.get(key);
            if (!stopping && current && !current.closed && shouldReconcile(current)) {
                // eslint-disable-next-line @typescript-eslint/no-use-before-define
                enqueue(key, false);
            }
        }, delay);
        timer.unref();
        pollingTimers.set(key, timer);
    }

    function queueReason(entry: QueueEntry): string {
        if (entry.deadlineAt !== undefined && entry.deadlineAt <= Date.now()) {
            return 'deadline';
        }
        return entry.webhook ? 'webhook' : 'background';
    }

    function githubFor(installationId: number): Promise<GitHub> {
        const cached = clients.get(installationId);
        if (cached) {
            return cached;
        }
        const loading = app.auth(installationId).then((octokit) => new GitHub(octokit, appId));
        clients.set(installationId, loading);
        // Share in-flight authentication, but do not cache a rejected client.
        void loading.catch(() => {
            if (clients.get(installationId) === loading) {
                clients.delete(installationId);
            }
        });
        return loading;
    }

    async function reconcileEntry(entry: QueueEntry): Promise<void> {
        if (stopping) {
            return;
        }
        const { key } = entry;
        const pollingTimer = pollingTimers.get(key);
        if (pollingTimer) {
            timers.clearTimeout(pollingTimer);
            pollingTimers.delete(key);
        }
        const queueWaitMs = Math.max(0, Date.now() - entry.enqueuedAt);
        const target = store.get(key);
        if (!target || !shouldReconcile(target)) {
            retry.success(key);
            return;
        }
        const previousTimer = settlingTimers.get(key);
        if (previousTimer) {
            timers.clearTimeout(previousTimer);
            settlingTimers.delete(key);
        }
        const attemptAt = Date.now();
        try {
            // Targets may reconcile concurrently; the scheduler reserves each
            // key until all of its GitHub reads and writes have finished.
            const github = await githubFor(target.installationId);
            const settleAt = await engine.reconcile(key, github);
            if (!stopping) {
                if (settleAt !== undefined) {
                    scheduleSettling(key, settleAt);
                }
                schedulePolling(key);
            }
            retry.success(key);
            reconcileStatus.succeeded += 1;
            reconcileStatus.lastSuccessAt = Date.now();
            app.log.debug(
                {
                    key,
                    installationId: target.installationId,
                    queueWaitMs,
                    reason: queueReason(entry),
                    settleAt,
                    durationMs: Date.now() - attemptAt,
                },
                'CI reconciliation completed',
            );
        } catch (error) {
            const retryAt = retry.failure(key, error, target.installationId);
            const currentTarget = store.get(key);
            if (currentTarget) {
                pending.enqueue(key, false, currentTarget.installationId, entry.deadlineAt);
            }
            reconcileStatus.failed += 1;
            reconcileStatus.lastFailureAt = Date.now();
            app.log.error(
                {
                    message: error instanceof Error ? error.message : 'Unknown reconciliation error',
                    key,
                    installationId: target.installationId,
                    queueWaitMs,
                    reason: queueReason(entry),
                    retryAt,
                    installationCooldownUntil: retry.cooldownFor(target.installationId),
                    quotaRemaining: quotaRemaining(error),
                    durationMs: Date.now() - attemptAt,
                },
                'CI reconciliation failed',
            );
        } finally {
            reconcileStatus.lastDurationMs = Date.now() - attemptAt;
        }
    }

    function startWork(): void {
        if (stopping || !ready) {
            return;
        }
        if (retryTimer) {
            timers.clearTimeout(retryTimer);
            retryTimer = undefined;
        }
        const available = (key: string): boolean => !running.has(key);
        while (running.size < concurrency) {
            const entry = pending.takeDue(dueAt, available);
            if (entry === null) {
                break;
            }
            // Reserve the key before yielding, so duplicate events can queue a
            // follow-up but cannot overlap this target's reconciliation.
            const task = Promise.resolve()
                .then(() => reconcileEntry(entry))
                .finally(() => {
                    running.delete(entry.key);
                    startWork();
                });
            running.set(entry.key, task);
        }
        if (running.size >= concurrency) {
            return;
        }
        // Exclude active keys from wake-ups as well as dispatch; otherwise an
        // in-flight duplicate could spin a zero-delay retry timer.
        const nextDueAt = pending.nextDueAt(dueAt, available);
        if (nextDueAt === null) {
            return;
        }
        retryTimer = timers.setTimeout(
            () => {
                retryTimer = undefined;
                startWork();
            },
            Math.min(2_147_483_647, Math.max(0, nextDueAt - Date.now())),
        );
        retryTimer.unref();
    }

    function enqueue(key: string, invalidate: boolean): void {
        if (stopping) {
            return;
        }
        if (invalidate) {
            engine.invalidate(key);
        }
        const target = store.get(key);
        if (!target) {
            return;
        }
        pending.enqueue(key, invalidate, target.installationId);
        startWork();
    }

    // Poll persisted targets without turning deferred retries into new attempts.
    function reconcileAll(): void {
        for (const target of store.all()) {
            if (
                shouldReconcile(target) &&
                !pollingTimers.has(target.key) &&
                !settlingTimers.has(target.key) &&
                retry.dueAt(target.key, target.installationId) <= Date.now()
            ) {
                enqueue(target.key, false);
            }
        }
    }

    const discovery = new Discovery(
        app,
        store,
        accepts,
        (key) => enqueue(key, false),
        300_000,
        retry,
        () => {
            if (!ready) {
                ready = true;
                reconcileAll();
            }
            startWork();
        },
    );

    app.on(
        ['installation.created', 'installation.unsuspend', 'installation.suspend', 'installation.deleted'],
        (context) => {
            if (context.payload.action === 'suspend' || context.payload.action === 'deleted') {
                store.retireInstallation(context.payload.installation.id);
                clients.delete(context.payload.installation.id);
            }
            discovery.requestSoon();
        },
    );

    app.on(['installation_repositories.added', 'installation_repositories.removed'], (context) => {
        if (context.payload.action === 'removed') {
            for (const repository of context.payload.repositories_removed) {
                store.retireRepository(context.payload.installation.id, repository.id);
            }
        }
        discovery.requestSoon();
    });

    app.on(
        [
            'pull_request.opened',
            'pull_request.reopened',
            'pull_request.synchronize',
            'pull_request.edited',
            'pull_request.ready_for_review',
            'pull_request.converted_to_draft',
            'pull_request.closed',
        ],
        (context) => {
            if (!accepts(context.repo().owner, context.repo().repo)) {
                return;
            }
            const installationId = context.payload.installation?.id;
            if (!installationId) {
                return;
            }
            if (!store.canAccess(installationId, context.payload.repository.id)) {
                discovery.requestSoon();
                return;
            }
            store.processDelivery(context.id, () => {
                const pull = context.payload.pull_request;
                const key = `${context.payload.repository.id}:${pull.number}`;
                const existing = store.get(key);
                const target: Target = existing ?? {
                    ...context.repo(),
                    key,
                    repositoryId: context.payload.repository.id,
                    installationId,
                    pullNumber: pull.number,
                    headSha: pull.head.sha,
                    baseSha: pull.base.sha,
                    mergeSha: pull.merge_commit_sha,
                    draft: pull.draft ?? false,
                    startedAt: Date.now(),
                    activityAt: Date.now(),
                    generation: 0,
                    checkId: null,
                    reviewId: null,
                    signature: null,
                    snapshotHash: null,
                    closed: false,
                };
                // Existing revisions are refreshed from the API, never replaced by a
                // possibly delayed webhook payload.
                store.put({ ...target, owner: context.repo().owner, repo: context.repo().repo, installationId });
                enqueue(key, true);
            });
        },
    );

    app.on(
        [
            'check_run.created',
            'check_run.completed',
            'check_run.rerequested',
            'check_suite.requested',
            'check_suite.completed',
            'check_suite.rerequested',
            'workflow_run.requested',
            'workflow_run.in_progress',
            'workflow_run.completed',
            'status',
        ],
        (context) => {
            if (!accepts(context.repo().owner, context.repo().repo)) {
                return;
            }
            const payload = context.payload;
            if (!store.canAccess(payload.installation?.id ?? 0, payload.repository.id)) {
                return;
            }
            let sha: string;
            if ('check_run' in payload) {
                if (payload.check_run.app?.id === appId && payload.action !== 'rerequested') {
                    return;
                }
                sha = payload.check_run.head_sha;
            } else if ('check_suite' in payload) {
                if (payload.check_suite.app.id === appId && payload.action !== 'rerequested') {
                    return;
                }
                sha = payload.check_suite.head_sha;
            } else if ('workflow_run' in payload) {
                sha = payload.workflow_run.head_sha;
            } else {
                sha = payload.sha;
            }
            store.processDelivery(context.id, () => {
                for (const target of store.all()) {
                    if (
                        !target.closed &&
                        target.repositoryId === payload.repository.id &&
                        (target.headSha === sha || target.mergeSha === sha)
                    ) {
                        if ('action' in payload && payload.action === 'rerequested') {
                            enqueue(target.key, true);
                        } else {
                            engine.invalidateSnapshot(target.key);
                            pending.enqueue(target.key, true, target.installationId);
                            startWork();
                        }
                    }
                }
            });
        },
    );

    // Poll persisted targets on startup and periodically: lost webhooks, crashes,
    // new workflows and API propagation delays must all be recoverable.
    const timer = setInterval(reconcileAll, interval);
    timer.unref();
    const initial = discovery.drain();
    return {
        status(): RuntimeStatus {
            return {
                startedAt,
                stopping,
                initialDiscoveryComplete: ready,
                discovery: discovery.status(),
                queue: {
                    ...pending.stats(dueAt),
                    running: running.size > 0,
                    active: running.size,
                },
                reconcile: { ...reconcileStatus },
                backoffUntil: retry.backoffUntil,
            };
        },
        async drain(): Promise<void> {
            await initial;
            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                await discovery.drain();
                const current = [...running.values()];
                if (current.length === 0) {
                    return;
                }
                // eslint-disable-next-line no-await-in-loop
                await Promise.all(current);
            }
        },
        async stop(): Promise<void> {
            stopping = true;
            clearInterval(timer);
            for (const settlingTimer of settlingTimers.values()) {
                timers.clearTimeout(settlingTimer);
            }
            settlingTimers.clear();
            for (const pollingTimer of pollingTimers.values()) {
                timers.clearTimeout(pollingTimer);
            }
            pollingTimers.clear();
            if (retryTimer) {
                timers.clearTimeout(retryTimer);
            }
            await discovery.stop();
            await initial;
            await Promise.all(running.values());
            store.close();
        },
    };
}
