import type { Probot } from 'probot';

export type Octokit = Awaited<ReturnType<Probot['auth']>>;

export interface Repository {
    owner: string;
    repo: string;
}

export interface Target extends Repository {
    key: string;
    repositoryId: number;
    installationId: number;
    pullNumber: number;
    headSha: string;
    baseSha: string;
    mergeSha: string | null;
    draft: boolean;
    startedAt: number;
    activityAt: number;
    generation: number;
    checkId: number | null;
    reviewId: number | null;
    signature: string | null;
    signatureCheckId?: number | null | undefined;
    snapshotHash: string | null;
    // Retain a terminal CI outcome until fresh pending work consumes it (null).
    // Undefined identifies legacy rows whose history still comes from signature.
    ciTerminalState?: 'success' | 'failure' | null | undefined;
    ciWaiting?: boolean | undefined;
    ciDeadline?: number | undefined;
    pendingChecks?: string[] | undefined;
    closed: boolean;
    closedChecksFinalized?: boolean | undefined;
}

export interface Check {
    attempt?: string;
    key: string;
    name: string;
    appId: number | null;
    status: string;
    conclusion: string | null;
    url: string;
}

export interface Snapshot {
    checks: Check[];
    files: string[];
}

export interface Outcome {
    state: 'pending' | 'success' | 'failure';
    summary: string;
}
