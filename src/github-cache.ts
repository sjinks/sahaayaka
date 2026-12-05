import type { PolicyOverrides } from './policy.js';
import type { Repository } from './types.js';

export class GitHubCache {
    private readonly mergeParents = new Map<string, string[]>();
    private readonly policies = new Map<string, { value: PolicyOverrides; expiresAt: number }>();

    public async getMergeParents(
        repository: Repository,
        sha: string,
        fetch: () => Promise<string[]>,
    ): Promise<string[]> {
        const key = JSON.stringify([repository.owner, repository.repo, sha]);
        const cached = this.mergeParents.get(key);
        if (cached) {
            return cached;
        }

        const parents = await fetch();
        if (this.mergeParents.size >= 500) {
            const oldest = this.mergeParents.keys().next().value;
            if (oldest !== undefined) {
                this.mergeParents.delete(oldest);
            }
        }
        this.mergeParents.set(key, parents);
        return parents;
    }

    public async getPolicy(
        repository: Repository,
        ref: string | undefined,
        fetch: () => Promise<PolicyOverrides>,
    ): Promise<PolicyOverrides> {
        const key = JSON.stringify([repository.owner, repository.repo, ref ?? null]);
        const cached = this.policies.get(key);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.value;
        }

        const value = await fetch();
        if (this.policies.size >= 500 && !this.policies.has(key)) {
            const oldest = this.policies.keys().next().value;
            if (oldest !== undefined) {
                this.policies.delete(oldest);
            }
        }
        this.policies.set(key, { value, expiresAt: Date.now() + 30_000 });
        return value;
    }
}
