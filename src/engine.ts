import { createHash } from 'node:crypto';
import type { Gateway, Pull } from './github.js';
import { Store } from './store.js';
import { type Policy, evaluate, pendingCIIdentities } from './policy.js';
import { isRateLimitError } from './retry.js';
import type { Outcome, Target } from './types.js';

export function revisionChanged(target: Target, pull: Pull): boolean {
    return target.headSha !== pull.headSha || target.baseSha !== pull.baseSha || target.mergeSha !== pull.mergeSha;
}

function terminalCIState(target: Target): 'success' | 'failure' | null {
    if (target.ciTerminalState !== undefined) {
        return target.ciTerminalState;
    }
    // Legacy rows have no separate CI history; seed it before publication can
    // replace their terminal signature with a pending reconciliation result.
    if (target.signature === null || target.signature.includes('"state":"pending"')) {
        return null;
    }
    return target.signature.includes('"state":"success"') ? 'success' : 'failure';
}

export class Engine {
    public constructor(
        private readonly store: Store,
        private readonly now: () => number = Date.now,
    ) {}

    public invalidate(key: string): void {
        const target = this.store.get(key);
        if (target) {
            const terminal = terminalCIState(target) !== null;
            this.store.put({
                ...target,
                generation: target.generation + 1,
                signature: null,
                ciTerminalState: null,
                activityAt: this.now(),
                startedAt: terminal ? this.now() : target.startedAt,
                closed: false,
                closedChecksFinalized: false,
            });
        }
    }

    public invalidateSnapshot(key: string): void {
        const target = this.store.get(key);
        if (target && !target.closed) {
            this.store.put({ ...target, generation: target.generation + 1 });
        }
    }

    private current(target: Target): boolean {
        const current = this.store.get(target.key);
        return (
            current?.generation === target.generation &&
            current.closed === target.closed &&
            this.store.canAccess(target.installationId, target.repositoryId)
        );
    }

    public async reconcile(key: string, github: Gateway): Promise<number | undefined> {
        let target = this.store.get(key);
        if (
            !target ||
            (target.closed && target.closedChecksFinalized === true) ||
            !this.store.canAccess(target.installationId, target.repositoryId)
        ) {
            return;
        }
        target.ciTerminalState = terminalCIState(target);
        try {
            const pull = await github.pull(target);
            if (pull.closed) {
                await this.close(target, github);
                return;
            }
            if (target.closed || !this.current(target)) {
                return;
            }
            const preparedTarget = await this.prepare(target, pull, github);
            if (!preparedTarget) {
                return;
            }
            target = preparedTarget;
            const snapshot = await github.snapshot(target, pull);
            if (!this.current(target)) {
                return;
            }
            // Owner defaults are mutable even when the PR revision is unchanged.
            const policy = await github.policy(target);
            if (!this.current(target)) {
                return;
            }
            const hash = createHash('sha256')
                .update(JSON.stringify(snapshot.checks.toSorted((a, b) => a.key.localeCompare(b.key))))
                .digest('hex');
            const pendingChecks = pendingCIIdentities(snapshot, policy);
            const waiting = pendingChecks.length > 0;
            const previousPending = target.pendingChecks;
            const newlyPending = pendingChecks.some((check) => !previousPending?.includes(check));
            const terminal = target.ciTerminalState !== null;
            const legacySuccess = target.ciWaiting === undefined && target.ciTerminalState === 'success';
            // Successful legacy gates were not waiting. Other legacy rows establish
            // a baseline without restarting work that may already have timed out.
            if (
                waiting &&
                terminal &&
                (target.ciWaiting === false || legacySuccess || (previousPending !== undefined && newlyPending))
            ) {
                target.startedAt = this.now();
                target.ciTerminalState = null;
            }
            target.pendingChecks = pendingChecks;
            if (hash !== target.snapshotHash) {
                target.snapshotHash = hash;
                target.activityAt = this.now();
            }
            target.ciWaiting = waiting;
            target.ciDeadline = waiting ? target.startedAt + policy.timeoutSeconds * 1000 : undefined;
            this.store.put(target);
            const outcome = evaluate(snapshot, policy, target.startedAt, target.activityAt, this.now());
            // Re-read the PR before publishing; delayed events must not move an
            // evaluation of an older revision onto the current revision.
            const freshPull = await github.pull(target);
            if (freshPull.closed) {
                await this.close(target, github);
                return;
            }
            if (!this.current(target) || revisionChanged(target, freshPull)) {
                return;
            }
            await this.finish(target, github, outcome, {
                approve: policy.approve && !freshPull.draft,
                commentOnApproval: policy.commentOnApproval,
            });
            if (
                this.current(target) &&
                outcome.state === 'pending' &&
                evaluate(
                    snapshot,
                    policy,
                    target.startedAt,
                    target.activityAt,
                    target.activityAt + policy.settleSeconds * 1000,
                ).state === 'success'
            ) {
                // eslint-disable-next-line consistent-return
                return target.activityAt + policy.settleSeconds * 1000;
            }
            if (
                this.current(target) &&
                waiting &&
                target.ciDeadline !== undefined &&
                (outcome.state === 'pending' || target.ciDeadline > this.now())
            ) {
                // eslint-disable-next-line consistent-return
                return target.ciDeadline;
            }
            // eslint-disable-next-line consistent-return
            return undefined;
        } catch (error) {
            if (!isRateLimitError(error)) {
                await this.fail(target, github);
            }
            throw error;
        }
    }

    private async close(target: Target, github: Gateway): Promise<void> {
        if (!this.current(target)) {
            return;
        }
        const closedTarget = { ...target, closed: true };
        this.store.put(closedTarget);
        const stillClosed = (): boolean => this.current(closedTarget);
        await github.cancelPendingChecks(closedTarget, stillClosed);
        if (stillClosed()) {
            this.store.put({ ...closedTarget, closedChecksFinalized: true });
        }
    }

    private async fail(target: Target, github: Gateway): Promise<void> {
        if (target.closed || !this.current(target) || target.checkId === null) {
            return;
        }
        try {
            await github.dismiss(target);
        } catch (error) {
            if (!isRateLimitError(error)) {
                await this.publishFailure(target, github);
            }
            throw error;
        }
        if (!this.current(target)) {
            return;
        }
        target.reviewId = null;
        this.store.put(target);
        await this.publishFailure(target, github);
    }

    private async publishFailure(target: Target, github: Gateway): Promise<void> {
        if (!this.current(target)) {
            return;
        }
        const checkId = await github.publish(
            target,
            'failure',
            'Unable to evaluate CI. Check the application logs and repository policy.',
        );
        if (!this.current(target)) {
            return;
        }
        target.checkId = checkId;
        target.signature = null;
        this.store.put(target);
    }

    private async prepare(target: Target, pull: Pull, github: Gateway): Promise<Target | undefined> {
        if (revisionChanged(target, pull)) {
            await github.dismiss(target);
            if (!this.current(target)) {
                return undefined;
            }
            target = {
                ...target,
                ...pull,
                startedAt: this.now(),
                activityAt: this.now(),
                generation: target.generation + 1,
                checkId: null,
                reviewId: null,
                signature: null,
                snapshotHash: null,
                ciTerminalState: null,
                ciWaiting: undefined,
                ciDeadline: undefined,
                pendingChecks: undefined,
            };
            this.store.put(target);
        }
        target.draft = pull.draft;
        if (target.signature === null) {
            // Discovery may already have persisted the new revision. Revoke old
            // approvals before check creation or publication can fail.
            await github.dismiss(target);
            if (!this.current(target)) {
                return undefined;
            }
            target.reviewId = null;
            this.store.put(target);
        }
        if (target.checkId === null || target.signature === null) {
            const checkId = await github.create(target);
            if (!this.current(target)) {
                return undefined;
            }
            target.checkId = checkId;
            this.store.put(target);
        }
        if (target.signature === null) {
            const checkId = await github.publish(target, 'pending', 'Reconciling current CI results.');
            if (!this.current(target)) {
                return undefined;
            }
            target.checkId = checkId;
            target.signature = JSON.stringify({ state: 'pending', summary: 'Reconciling current CI results.' });
            target.signatureCheckId = target.checkId;
            this.store.put(target);
        }
        return target;
    }

    private async finish(
        target: Target,
        github: Gateway,
        outcome: Outcome,
        approval: Pick<Policy, 'approve' | 'commentOnApproval'>,
    ): Promise<void> {
        if (outcome.state !== 'success' || !approval.approve) {
            await github.dismiss(target);
            if (!this.current(target)) {
                return;
            }
            target.reviewId = null;
            this.store.put(target);
        }
        // A pending replacement may have been created before a crashed publish
        // persisted its ID. Recover it before comparing the durable signature.
        const recoveredCheckId = await github.create(target);
        if (!this.current(target)) {
            return;
        }
        target.checkId = recoveredCheckId;
        this.store.put(target);
        const signature = JSON.stringify(outcome);
        if (signature !== target.signature || target.signatureCheckId !== target.checkId) {
            const checkId = await github.publish(target, outcome.state, outcome.summary);
            if (!this.current(target)) {
                return;
            }
            target.checkId = checkId;
            target.signature = signature;
            target.signatureCheckId = checkId;
        }
        if (outcome.state !== 'pending') {
            target.ciTerminalState = outcome.state;
        }
        this.store.put(target);
        if (outcome.state === 'success' && approval.approve && target.reviewId === null) {
            const reviewId = await github.approve(target, approval.commentOnApproval);
            if (!this.current(target)) {
                // Record first so a subsequent reconciliation can dismiss it.
                const current = this.store.get(target.key);
                if (current) {
                    this.store.put({ ...current, reviewId });
                }
                return;
            }
            target.reviewId = reviewId;
            this.store.put(target);
        }
    }
}
