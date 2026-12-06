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
        deadline: 0,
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

void test('due rechecks precede an older polling backlog and select the earliest deadline first', () => {
    const queue = new WorkQueue(() => 1_000);
    for (let index = 0; index < 20; index += 1) {
        queue.enqueue(`poll-${index}`, false, 1);
    }
    queue.enqueue('webhook', true, 1);
    queue.enqueue('later-deadline', false, 1, 1_000);
    queue.enqueue('overdue', false, 1, 900);

    assert.equal(queue.stats(() => 0).deadline, 2);
    assert.equal(queue.takeDue(() => 0)?.key, 'overdue');
    assert.equal(queue.takeDue(() => 0)?.key, 'later-deadline');
    assert.equal(queue.takeDue(() => 0)?.key, 'webhook');
    assert.equal(queue.takeDue(() => 0)?.key, 'poll-0');
});

void test('continuous due rechecks allow a webhook after four turns and polling after eight urgent turns', () => {
    const queue = new WorkQueue(() => 1_000);
    queue.enqueue('poll', false);
    for (let index = 0; index < 12; index += 1) {
        queue.enqueue(`deadline-${index}`, false, 1, 900);
        queue.enqueue(`webhook-${index}`, true, 1);
    }
    const selected = Array.from({ length: 9 }, () => queue.takeDue(() => 0)?.key);
    assert.deepEqual(selected, [
        'deadline-0',
        'deadline-1',
        'deadline-2',
        'deadline-3',
        'webhook-0',
        'deadline-4',
        'deadline-5',
        'deadline-6',
        'poll',
    ]);
});

void test('deadline priority cannot bypass installation cooldowns and remains available at the exact retry boundary', () => {
    let now = 1_000;
    const queue = new WorkQueue(() => now);
    queue.enqueue('limited-deadline', false, 1, 900);
    queue.enqueue('healthy-poll', false, 2);
    const dueAt = (_key: string, installationId?: number): number => (installationId === 1 ? 2_000 : 0);

    assert.equal(queue.takeDue(dueAt)?.key, 'healthy-poll');
    assert.equal(queue.takeDue(dueAt), null);
    assert.equal(queue.nextDueAt(dueAt), 2_000);
    assert.equal(queue.stats(dueAt).deferred, 1);
    now = 1_999;
    assert.equal(queue.takeDue(dueAt), null);
    now = 2_000;
    assert.equal(queue.takeDue(dueAt)?.key, 'limited-deadline');
});

void test('active keys are excluded from both dispatch and retry wake-ups without losing a queued follow-up', () => {
    const queue = new WorkQueue(() => 1_000);
    queue.enqueue('active', true, 1, 900);
    queue.enqueue('deferred', false, 2);
    let active = true;
    const available = (key: string): boolean => key !== 'active' || !active;
    const dueAt = (key: string): number => (key === 'deferred' ? 2_000 : 0);

    assert.equal(queue.takeDue(dueAt, available), null);
    assert.equal(queue.nextDueAt(dueAt, available), 2_000);
    active = false;
    assert.equal(queue.takeDue(dueAt, available)?.key, 'active');
    assert.equal(queue.nextDueAt(dueAt, available), 2_000);
});

void test('duplicate polling and webhook events retain the earliest queued deadline and its original age', () => {
    let now = 100;
    const queue = new WorkQueue(() => now);
    queue.enqueue('target', false, 1);
    now = 200;
    queue.enqueue('target', false, 1, 200);
    queue.enqueue('target', true, 2, 150);
    queue.enqueue('target', false, undefined, 190);
    queue.enqueue('target', false);

    assert.deepEqual(
        queue.takeDue(() => 0),
        {
            key: 'target',
            installationId: 2,
            webhook: true,
            enqueuedAt: 100,
            deadlineAt: 150,
        },
    );
    assert.equal(
        queue.takeDue(() => 0),
        null,
    );
});
