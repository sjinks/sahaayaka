import { ProbotOctokit } from 'probot';

const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 300_000;
const RATE_LIMIT_FALLBACK_MS = 60_000;

export const SahaayakaOctokit = ProbotOctokit.defaults({
    throttle: {
        onRateLimit: () => false,
        onSecondaryRateLimit: () => false,
    },
    // Retain Octokit's default exclusions and send HTTP 429 to the work queue.
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451] },
});

interface ApiError {
    status?: unknown;
    message?: unknown;
    response?: { headers?: unknown };
    headers?: unknown;
}

function header(headers: unknown, name: string): string | undefined {
    if (headers instanceof Headers) {
        return headers.get(name) ?? undefined;
    }
    if (typeof headers !== 'object' || headers === null) {
        return undefined;
    }
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name && (typeof value === 'string' || typeof value === 'number')) {
            return String(value);
        }
    }
    return undefined;
}

function retryAfterDelay(retryAfter: string | undefined, now: number): number | null {
    if (retryAfter === undefined) {
        return null;
    }
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return seconds * 1_000;
    }
    const date = Date.parse(retryAfter);
    return Number.isFinite(date) ? date - now : null;
}

function rateLimitUntil(error: unknown, now: number): number | null {
    if (typeof error !== 'object' || error === null) {
        return null;
    }
    const apiError = error as ApiError;
    if (apiError.status !== 403 && apiError.status !== 429) {
        return null;
    }
    const headers = apiError.response?.headers ?? apiError.headers;
    const remaining = header(headers, 'x-ratelimit-remaining');
    const reset = Number(header(headers, 'x-ratelimit-reset'));
    const retryAfter = header(headers, 'retry-after');
    const secondary =
        typeof apiError.message === 'string' && /secondary rate limit|abuse detection/iu.test(apiError.message);
    if (apiError.status === 403 && remaining !== '0' && retryAfter === undefined && !secondary) {
        return null;
    }
    const retryDelay = retryAfterDelay(retryAfter, now);
    const resetDelay = remaining === '0' && Number.isFinite(reset) && reset > 0 ? reset * 1_000 - now : null;
    const delay =
        retryDelay === null && resetDelay === null
            ? RATE_LIMIT_FALLBACK_MS
            : Math.max(retryDelay ?? 0, resetDelay ?? 0);
    return now + Math.max(BASE_DELAY_MS, Math.min(Number.MAX_SAFE_INTEGER - now, delay));
}

export function isRateLimitError(error: unknown): boolean {
    return rateLimitUntil(error, Date.now()) !== null;
}

export function quotaRemaining(error: unknown): number | null {
    if (typeof error !== 'object' || error === null) {
        return null;
    }
    const apiError = error as ApiError;
    const value = header(apiError.response?.headers ?? apiError.headers, 'x-ratelimit-remaining');
    if (value === undefined || !/^\d+$/u.test(value)) {
        return null;
    }
    const remaining = Number(value);
    return Number.isSafeInteger(remaining) ? remaining : null;
}

interface RetryState {
    failures: number;
    retryAt: number;
}

export class RetryPolicy {
    private readonly states = new Map<string, RetryState>();
    private cooldownUntil = 0;
    private readonly installationCooldowns = new Map<number, number>();

    public constructor(private readonly now: () => number = Date.now) {}

    public failure(key: string, error: unknown, installationId?: number): number {
        const current = this.states.get(key);
        const failures = (current?.failures ?? 0) + 1;
        const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(failures - 1, 20));
        const limitedUntil = rateLimitUntil(error, this.now());
        if (limitedUntil !== null) {
            if (installationId === undefined) {
                this.cooldownUntil = Math.max(this.cooldownUntil, limitedUntil);
            } else {
                const currentCooldown = this.installationCooldowns.get(installationId) ?? 0;
                this.installationCooldowns.set(installationId, Math.max(currentCooldown, limitedUntil));
            }
        }
        const retryAt = Math.max(this.now() + delay, this.dueAt(key, installationId));
        this.states.set(key, { failures, retryAt });
        return retryAt;
    }

    public success(key: string): void {
        this.states.delete(key);
    }

    public retryAt(key: string): number | null {
        return this.states.get(key)?.retryAt ?? null;
    }

    public failures(key: string): number {
        return this.states.get(key)?.failures ?? 0;
    }

    public dueAt(key: string, installationId?: number): number {
        const installationCooldown =
            installationId === undefined ? 0 : (this.installationCooldowns.get(installationId) ?? 0);
        return Math.max(this.states.get(key)?.retryAt ?? 0, this.cooldownUntil, installationCooldown);
    }

    public cooldownFor(installationId: number): number | null {
        const deadline = this.installationCooldowns.get(installationId) ?? 0;
        return deadline > this.now() ? deadline : null;
    }

    public get backoffUntil(): number | null {
        return this.cooldownUntil > this.now() ? this.cooldownUntil : null;
    }
}
