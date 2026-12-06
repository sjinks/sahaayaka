import { minimatch } from 'minimatch';
import { z } from 'zod';
import type { Check, Outcome, Snapshot } from './types.js';

const requirementSchema = z.strictObject({
    name: z.string().min(1),
    appId: z.number().int().positive().optional(),
    paths: z.array(z.string().min(1)).min(1).optional(),
    ignorePaths: z.array(z.string().min(1)).optional(),
});

const policyFields = {
    approve: z.boolean(),
    commentOnApproval: z.boolean(),
    settleSeconds: z.number().int().min(10).max(600),
    timeoutSeconds: z.number().int().min(60).max(604800),
    allowEmpty: z.boolean(),
    allowedConclusions: z.array(z.enum(['success', 'neutral', 'skipped'])).min(1),
    requiredChecks: z.array(requirementSchema),
};

export const policyOverridesSchema = z.strictObject(policyFields).partial();

export const policySchema = z.strictObject({
    approve: policyFields.approve.default(false),
    commentOnApproval: policyFields.commentOnApproval.default(true),
    settleSeconds: policyFields.settleSeconds.default(30),
    timeoutSeconds: policyFields.timeoutSeconds.default(3600),
    allowEmpty: policyFields.allowEmpty.default(false),
    allowedConclusions: policyFields.allowedConclusions.default(['success', 'skipped', 'neutral']),
    requiredChecks: policyFields.requiredChecks.default([]),
});

export type PolicyOverrides = z.infer<typeof policyOverridesSchema>;
export type Policy = z.infer<typeof policySchema>;

function applies(requirement: Policy['requiredChecks'][number], files: string[]): boolean {
    return files.some(
        (file) =>
            (!requirement.paths || requirement.paths.some((pattern) => minimatch(file, pattern, { dot: true }))) &&
            !requirement.ignorePaths?.some((pattern) => minimatch(file, pattern, { dot: true })),
    );
}

function describe(check: Check): string {
    return `${check.name}: ${check.status === 'completed' ? (check.conclusion ?? 'unknown') : check.status}`;
}

function missingRequirements(snapshot: Snapshot, policy: Policy): Policy['requiredChecks'] {
    return policy.requiredChecks.filter(
        (requirement) =>
            applies(requirement, snapshot.files) &&
            !snapshot.checks.some(
                (check) =>
                    check.name === requirement.name &&
                    (requirement.appId === undefined || check.appId === requirement.appId),
            ),
    );
}

export function pendingCIIdentities(snapshot: Snapshot, policy: Policy): string[] {
    const identities = snapshot.checks
        .filter((check) => check.status !== 'completed')
        .map((check) => JSON.stringify([check.key, check.attempt ?? null]));
    for (const requirement of missingRequirements(snapshot, policy)) {
        identities.push(JSON.stringify(['missing', requirement.name, requirement.appId ?? null]));
    }
    if (!snapshot.checks.length && !identities.length && !policy.allowEmpty) {
        identities.push(JSON.stringify(['empty']));
    }
    return identities;
}

export function evaluate(
    snapshot: Snapshot,
    policy: Policy,
    startedAt: number,
    activityAt: number,
    now: number,
): Outcome {
    const failed = snapshot.checks.filter(
        (check) =>
            check.status === 'completed' &&
            (!check.conclusion || !policy.allowedConclusions.some((conclusion) => conclusion === check.conclusion)),
    );
    if (failed.length) {
        return { state: 'failure', summary: failed.map(describe).join('\n') };
    }

    const waiting = snapshot.checks.filter((check) => check.status !== 'completed').map(describe);
    const applicable = policy.requiredChecks.filter((requirement) => applies(requirement, snapshot.files));
    for (const requirement of missingRequirements(snapshot, policy)) {
        waiting.push(`Missing required check: ${requirement.name}`);
    }

    if (!snapshot.checks.length && !applicable.length && !policy.allowEmpty) {
        waiting.push('No checks observed. Set allowEmpty explicitly to permit this.');
    }
    if (waiting.length) {
        return {
            state: now - startedAt >= policy.timeoutSeconds * 1000 ? 'failure' : 'pending',
            summary: `${now - startedAt >= policy.timeoutSeconds * 1000 ? 'Timed out waiting for CI.\n' : ''}${waiting.join('\n')}`,
        };
    }
    if (now - activityAt < policy.settleSeconds * 1000) {
        return { state: 'pending', summary: 'Waiting for additional CI runs to appear.' };
    }
    return {
        state: 'success',
        summary: snapshot.checks.length
            ? `All ${snapshot.checks.length} current checks passed.\n${snapshot.checks.map(describe).join('\n')}`
            : 'No checks are required for these changes.',
    };
}
