import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkQueue } from '../src/work-queue.js';

void test('installation cooldowns defer only the matching queued work through the deadline', () => {
    let now = 100;
    const queue = new WorkQueue(() => now);
    queue.enqueue('limited', true, 1);
    queue.enqueue('available', false, 2);
    const dueAt = (_key: string, installationId?: number): number => (installationId === 1 ? 200 : 0);

    assert.equal(queue.nextDueAt(dueAt), 0);
    assert.deepEqual(queue.stats(dueAt), {
        webhook: 1,
        background: 1,
        oldestEnqueuedAt: 100,
        deferred: 1,
    });
    assert.equal(queue.takeDue(dueAt)?.key, 'available');
    assert.equal(queue.nextDueAt(dueAt), 200);
    assert.equal(queue.takeDue(dueAt), null);
    now = 200;
    assert.equal(queue.takeDue(dueAt)?.key, 'limited');
    assert.equal(queue.nextDueAt(dueAt), null);
});

void test('deduplicated entries retain or refresh installation identity without resetting age', () => {
    let now = 100;
    const queue = new WorkQueue(() => now);
    queue.enqueue('target', false, 1);
    now = 150;
    queue.enqueue('target', true, 2);
    queue.enqueue('target', false);

    assert.equal(queue.takeDue((_key, installationId) => (installationId === 2 ? 0 : 300))?.enqueuedAt, 100);
    assert.equal(
        queue.takeDue(() => 0),
        null,
    );
});
