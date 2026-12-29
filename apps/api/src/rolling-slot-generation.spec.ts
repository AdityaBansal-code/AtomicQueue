import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import {
  GENERATE_WEEKLY_SLOTS_JOB,
  STARTUP_SLOT_GENERATION_JOB_ID,
  registerRollingSlotGeneration,
  runRollingSlotGeneration,
} from './rolling-slot-generation.js';

test('rolling generation visits every tenant and reports late failure for retry', async () => {
  const visited: string[] = [], succeeded: string[] = [], failed: string[] = [];
  await assert.rejects(runRollingSlotGeneration(['first', 'broken', 'last'], async (id) => {
    visited.push(id);
    if (id === 'broken') throw new Error('simulated tenant failure');
    return { created: 1, skippedExisting: 0, skippedInactiveProviders: 0 };
  }, (id) => succeeded.push(id), (id) => failed.push(id)), /1 of 3 businesses/);
  assert.deepEqual(visited, ['first', 'broken', 'last']);
  assert.deepEqual(succeeded, ['first', 'last']);
  assert.deepEqual(failed, ['broken']);
});

test('simultaneous worker boots retain one scheduler and one startup job with bounded retries', async () => {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(process.env.REDIS_URL ?? '', /^redis:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/\d+)?$/);
  const url = new URL(process.env.REDIS_URL!);
  // Unique isolated queue; no production or existing queue is touched.
  const queue = new Queue('atomicqueue-slot-scheduler-test-' + randomUUID(), {
    connection: { host: url.hostname, port: Number(url.port), db: Number(url.pathname.slice(1) || 0) },
  });
  try {
    await Promise.all([registerRollingSlotGeneration(queue), registerRollingSlotGeneration(queue)]);
    const schedulers = await queue.getJobSchedulers();
    assert.equal(schedulers.length, 1);
    assert.equal(schedulers[0].key, GENERATE_WEEKLY_SLOTS_JOB);
    const startup = await queue.getJob(STARTUP_SLOT_GENERATION_JOB_ID);
    assert.ok(startup);
    assert.equal(startup.name, GENERATE_WEEKLY_SLOTS_JOB);
    assert.equal(startup.opts.attempts, 3);
    assert.deepEqual(startup.opts.backoff, { type: 'exponential', delay: 60_000 });
    assert.equal(await queue.getWaitingCount(), 1);
    assert.equal(await queue.getDelayedCount(), 1);
  } finally {
    await queue.removeJobScheduler(GENERATE_WEEKLY_SLOTS_JOB);
    await (await queue.getJob(STARTUP_SLOT_GENERATION_JOB_ID))?.remove();
    await queue.close();
  }
});
