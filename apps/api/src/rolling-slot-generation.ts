import type { Queue } from 'bullmq';
import type { GenerateSlotsResult } from './modules/slots/index.js';

export const GENERATE_WEEKLY_SLOTS_JOB = 'generate-weekly-slots';
export const STARTUP_SLOT_GENERATION_JOB_ID = 'generate-weekly-slots-startup';

const retryOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const;

/**
 * Existing daily scheduler plus a cold-start catch-up. BullMQ's fixed
 * scheduler id and startup job id coalesce simultaneous worker starts.
 * Completed/failed startup jobs do not prevent a later cold-start catch-up.
 */
export async function registerRollingSlotGeneration(
  queue: Pick<Queue, 'upsertJobScheduler' | 'add'>,
): Promise<void> {
  await queue.upsertJobScheduler(
    GENERATE_WEEKLY_SLOTS_JOB,
    { pattern: '0 0 * * *', tz: 'UTC' },
    { name: GENERATE_WEEKLY_SLOTS_JOB, data: {}, opts: retryOptions },
  );
  await queue.add(GENERATE_WEEKLY_SLOTS_JOB, {}, {
    ...retryOptions,
    jobId: STARTUP_SLOT_GENERATION_JOB_ID,
  });
}

/**
 * A failing tenant must not starve tenants later in the list. Report each
 * outcome, then fail the job so its bounded retry can safely rerun the
 * idempotent insert-only generation for every tenant.
 */
export async function runRollingSlotGeneration(
  businessIds: readonly string[],
  generate: (businessId: string) => Promise<GenerateSlotsResult>,
  onSuccess: (businessId: string, result: GenerateSlotsResult) => void,
  onFailure: (businessId: string, error: unknown) => void,
): Promise<void> {
  let failed = 0;
  for (const businessId of businessIds) {
    try {
      const result = await generate(businessId);
      onSuccess(businessId, result);
    } catch (error) {
      failed++;
      onFailure(businessId, error);
    }
  }
  if (failed > 0) {
    throw new Error(`Slot generation failed for ${failed} of ${businessIds.length} businesses; retrying safely`);
  }
}
