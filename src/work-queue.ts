export interface QueueEntry {
    key: string;
    installationId?: number | undefined;
    webhook: boolean;
    enqueuedAt: number;
    deadlineAt?: number | undefined;
}

const URGENT_BURST_LIMIT = 8;
const DEADLINE_BURST_LIMIT = 4;

export class WorkQueue {
    private readonly entries = new Map<string, QueueEntry>();
    private urgentBurst = 0;
    private deadlineBurst = 0;

    public constructor(private readonly now: () => number = Date.now) {}

    public enqueue(key: string, webhook: boolean, installationId?: number, deadlineAt?: number): void {
        const existing = this.entries.get(key);
        if (existing) {
            existing.webhook ||= webhook;
            existing.installationId = installationId ?? existing.installationId;
            if (deadlineAt !== undefined) {
                existing.deadlineAt = Math.min(existing.deadlineAt ?? deadlineAt, deadlineAt);
            }
            return;
        }
        this.entries.set(key, { key, installationId, webhook, enqueuedAt: this.now(), deadlineAt });
    }

    public takeDue(
        dueAt: (key: string, installationId?: number) => number,
        available: (key: string) => boolean = () => true,
    ): QueueEntry | null {
        let deadline: QueueEntry | undefined;
        let webhook: QueueEntry | undefined;
        let background: QueueEntry | undefined;
        for (const entry of this.entries.values()) {
            if (!available(entry.key) || dueAt(entry.key, entry.installationId) > this.now()) {
                continue;
            }
            if (entry.deadlineAt !== undefined && entry.deadlineAt <= this.now()) {
                if (deadline === undefined || entry.deadlineAt < (deadline.deadlineAt ?? 0)) {
                    deadline = entry;
                }
            } else if (entry.webhook) {
                webhook ??= entry;
            } else {
                background ??= entry;
            }
        }
        // Due rechecks lead, but neither webhook traffic nor routine polling
        // may starve under a continuous stream of higher-priority work.
        const urgent = this.deadlineBurst < DEADLINE_BURST_LIMIT ? (deadline ?? webhook) : (webhook ?? deadline);
        const selected = this.urgentBurst < URGENT_BURST_LIMIT ? (urgent ?? background) : (background ?? urgent);
        if (!selected) {
            return null;
        }
        this.entries.delete(selected.key);
        const isDeadline = selected.deadlineAt !== undefined && selected.deadlineAt <= this.now();
        this.deadlineBurst = isDeadline ? Math.min(this.deadlineBurst + 1, DEADLINE_BURST_LIMIT) : 0;
        this.urgentBurst = selected.webhook || isDeadline ? Math.min(this.urgentBurst + 1, URGENT_BURST_LIMIT) : 0;
        return selected;
    }

    public nextDueAt(
        dueAt: (key: string, installationId?: number) => number,
        available: (key: string) => boolean = () => true,
    ): number | null {
        let next: number | null = null;
        for (const entry of this.entries.values()) {
            if (!available(entry.key)) {
                continue;
            }
            const due = dueAt(entry.key, entry.installationId);
            next = next === null ? due : Math.min(next, due);
        }
        return next;
    }

    public stats(dueAt: (key: string, installationId?: number) => number): {
        webhook: number;
        deadline: number;
        background: number;
        oldestEnqueuedAt: number | null;
        deferred: number;
    } {
        let webhook = 0;
        let deadline = 0;
        let background = 0;
        let oldestEnqueuedAt: number | null = null;
        let deferred = 0;
        for (const entry of this.entries.values()) {
            if (entry.deadlineAt !== undefined && entry.deadlineAt <= this.now()) {
                deadline += 1;
            } else if (entry.webhook) {
                webhook += 1;
            } else {
                background += 1;
            }
            oldestEnqueuedAt =
                oldestEnqueuedAt === null ? entry.enqueuedAt : Math.min(oldestEnqueuedAt, entry.enqueuedAt);
            deferred += Number(dueAt(entry.key, entry.installationId) > this.now());
        }
        return { webhook, deadline, background, oldestEnqueuedAt, deferred };
    }
}
