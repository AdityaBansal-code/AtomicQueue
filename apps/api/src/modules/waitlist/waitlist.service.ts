import { randomBytes } from 'node:crypto';
import mongoose, { type ClientSession } from 'mongoose';
import { AppError } from '../../lib/Apperror.js';
import { env } from '../../lib/env.js';
import { logger } from '../../lib/logger.js';
import { getSlotById, reserveSlotForWaitlist, releaseWaitlistReservation, hasActiveWaitlistHold } from '../slots/index.js';
import { getBusinessById } from '../tenants/index.js';
import { getServiceById } from '../services/index.js';
import { listProviders } from '../providers/index.js';
import { sendEmail } from '../notifications/index.js';
import {
  WaitlistEntryModel,
  type WaitlistStatus,
} from './waitlist.model.js';
import { jobsQueue } from '../../lib/queue.js';

const WAITLIST_NOTIFICATION_TTL_MS = 15 * 60 * 1000;
const WAITLIST_EXPIRE_CHECK_JOB = 'waitlist-expire-check';

export interface JoinWaitlistInput {
  businessId: string;

  customer: {
    name: string;
    contact: string;
  };

  desiredServiceId: string;
  desiredProviderId?: string;
}

export interface WaitlistEntryItem {
  id: string;
  businessId: string;
  customer: {
    name: string;
    contact: string;
  };
  desiredServiceId: string;
  desiredProviderId: string | null;
  status: WaitlistStatus;
  createdAt: string;
}

function toWaitlistItem(
  entry: WaitlistEntryDocumentLike,
): WaitlistEntryItem {
  return {
    id: String(entry._id),
    businessId: entry.businessId,
    customer: {
      name: entry.customer.name,
      contact: entry.customer.contact,
    },
    desiredServiceId: entry.desiredServiceId,
    desiredProviderId: entry.desiredProviderId ?? null,
    status: entry.status,
    createdAt: entry.createdAt.toISOString(),
  };
}

type WaitlistEntryDocumentLike = {
  _id: unknown;
  businessId: string;
  customer: {
    name: string;
    contact: string;
  };
  desiredServiceId: string;
  desiredProviderId?: string;
  status: WaitlistStatus;
  createdAt: Date;
};

/**
 * Adds a customer to the FIFO waitlist.
 */
export async function joinWaitlist(
  input: JoinWaitlistInput,
): Promise<WaitlistEntryItem> {
  const name = input.customer.name.trim();
  const contact = input.customer.contact.trim().toLowerCase();

  if (!name || !contact) {
    throw new AppError(
      400,
      'INVALID_CUSTOMER',
      'Customer name and contact are required.',
    );
  }

  if (!input.desiredServiceId) {
    throw new AppError(
      400,
      'INVALID_SERVICE',
      'A desired service is required.',
    );
  }

  const service = await getServiceById(input.businessId, input.desiredServiceId);
  if (!service?.isActive) throw new AppError(400, 'INVALID_SERVICE', 'Select an active service.');
  if (input.desiredProviderId && !(await listProviders(input.businessId)).some((p)=>p.providerId===input.desiredProviderId)) {
    throw new AppError(400, 'INVALID_PROVIDER', 'Select an available provider.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) {
    throw new AppError(400, 'INVALID_CUSTOMER', 'A valid email address is required.');
  }
  // Retrying the same form should not create extra active queue entries.
  const existing = await WaitlistEntryModel.findOne({
    businessId: input.businessId, desiredServiceId: input.desiredServiceId,
    desiredProviderId: input.desiredProviderId ?? null, 'customer.contact': contact,
    status: { $in: ['waiting','notified'] },
  }).lean();
  if (existing) return toWaitlistItem(existing);
  const entry = await WaitlistEntryModel.create({
    businessId: input.businessId,
    customer: {
      name,
      contact,
    },
    desiredServiceId: input.desiredServiceId,
    desiredProviderId: input.desiredProviderId,
    status: 'waiting',
  });

  return toWaitlistItem(entry);
}

/**
 * Lists active waitlist entries for a business.
 * FIFO order is preserved.
 */
export async function listWaitlist(
  businessId: string,
): Promise<WaitlistEntryItem[]> {
  const entries = await WaitlistEntryModel.find({
    businessId,
    status: {
      $in: ['waiting', 'notified'],
    },
  })
    .sort({ createdAt: 1 })
    .lean();

  return entries.map(toWaitlistItem);
}

/**
 * Finds the next waiting customer for a slot.
 *
 * Matching:
 * - same business
 * - same service
 * - optional provider preference must match exactly
 * - FIFO by createdAt
 *
 * This function only identifies the candidate. It does not reserve
 * the slot and does not send a notification.
 */
export async function findNextMatchingWaitlistEntry(
  businessId: string,
  slotId: string,
  session?: ClientSession,
): Promise<WaitlistEntryItem | null> {
  const slot = await getSlotById(businessId, slotId);

  if (!slot || slot.status !== 'available' || new Date(slot.datetime).getTime() <= Date.now()) {
    return null;
  }

  const entry = await WaitlistEntryModel.findOne({
    businessId,
    desiredServiceId: slot.serviceId,
    status: 'waiting',
    $or: [
      { desiredProviderId: slot.providerId },
      { desiredProviderId: { $exists: false } },
    ],
  })
    .sort({ createdAt: 1, _id: 1 })
    .session(session ?? null)
    .lean();

  if (!entry) {
    return null;
  }

  return toWaitlistItem(entry);
}

/**
 * Marks one waitlist entry as notified.
 *
 * The conditional status check prevents two workers from notifying
 * the same waiting entry concurrently.
 */
export async function markWaitlistEntryNotified(
  entryId: string, session?: ClientSession,
): Promise<WaitlistEntryItem | null> {
  const entry = await WaitlistEntryModel.findOneAndUpdate(
    { _id: entryId, status: 'waiting' },
    { $set: { status: 'notified', notifiedAt: new Date() } },
    { returnDocument: 'after', session },
  ).lean();
  if (!entry) return null;
  if (!session) await scheduleWaitlistExpiry(entryId);
  return toWaitlistItem(entry);
}

async function scheduleWaitlistExpiry(entryId: string): Promise<void> {
  try {
    await jobsQueue.add(WAITLIST_EXPIRE_CHECK_JOB, { entryId }, {
      delay: WAITLIST_NOTIFICATION_TTL_MS,
      jobId: 'waitlist-expire-' + entryId,
      removeOnComplete: true,
      removeOnFail: 100,
    });
  } catch (error) {
    // A minute-sweep backstop still expires this reservation if enqueue is unavailable.
    logger.warn({ err: error, entryId }, 'waitlist expiry enqueue failed');
  }
}

export async function markWaitlistEntryConverted(
  businessId: string, entryId: string, session: ClientSession,
): Promise<boolean> {
  const r = await WaitlistEntryModel.updateOne(
    { _id: entryId, businessId, status: 'notified' },
    { $set: { status: 'converted' } }, { session });
  return r.modifiedCount === 1;
}

export async function expireWaitlistEntry(entryId: string): Promise<boolean> {
  if (!mongoose.isValidObjectId(entryId)) return false;
  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(async () => {
      // A customer who claimed within their reservation still has the full hold window.
      if (await hasActiveWaitlistHold(entryId, session)) return null;
      const entry = await WaitlistEntryModel.findOneAndUpdate(
        { _id: entryId, status: 'notified', notifiedAt: { $lte: new Date(Date.now() - WAITLIST_NOTIFICATION_TTL_MS) } },
        { $set: { status: 'expired' }, $unset: { notifiedAt: 1 } },
        { returnDocument: 'before', session },
      ).lean();
      if (!entry) return null;
      return { released: await releaseWaitlistReservation(entryId, session) };
    });
    if (result?.released) void notifyNextWaitlistEntry(result.released.businessId, result.released.slotId);
    return result !== null;
  } finally {
    await session.endSession();
  }
}

export async function expireStaleWaitlistEntries(): Promise<void> {
  const entries = await WaitlistEntryModel.find({
    status: 'notified', notifiedAt: { $lte: new Date(Date.now() - WAITLIST_NOTIFICATION_TTL_MS) },
  }).select({ _id: 1 }).sort({ notifiedAt: 1 }).limit(1000).lean();
  for (const entry of entries) await expireWaitlistEntry(String(entry._id));
}

/**
 * The Phase 3 "trigger on slot release": finds the next matching
 * waiting entry for a slot that just came back to 'available' and
 * notifies them by email, marking the entry 'notified' so a second
 * concurrent release for the same slot doesn't re-notify. Best-effort
 * and never throws — a missed notification here just means this entry
 * stays 'waiting' and is picked up by the next matching opening
 * instead (architecture doc §6), same as everywhere else in this
 * project that treats notifications as best-effort, not guaranteed.
 *
 * This is the Phase 3 foundation for what `waitlist-notify` (the
 * BullMQ job, Phase 4) eventually replaces — a synchronous call for
 * now, since the job queue isn't wired to this trigger yet.
 */
export async function notifyNextWaitlistEntry(businessId: string, slotId: string): Promise<void> {
  const session = await mongoose.startSession();
  const token = randomBytes(32).toString('base64url');
  try {
    const marked = await session.withTransaction(async () => {
      const candidate = await findNextMatchingWaitlistEntry(businessId, slotId, session);
      if (!candidate || !await reserveSlotForWaitlist(businessId, slotId, candidate.id, token, session)) return null;
      const entry = await markWaitlistEntryNotified(candidate.id, session);
      if (!entry) throw new Error('Waitlist candidate changed while claiming reservation');
      return entry;
    });
    if (!marked) return;
    await scheduleWaitlistExpiry(marked.id);
    const business = await getBusinessById(businessId);
    if (!business) return;
    await sendEmail({
      to: marked.customer.contact,
      subject: 'A slot just opened up',
      text: 'Good news ? a slot you are waiting for is available again. Claim it: ' +
        env.FRONTEND_URL + '/b/' + business.slug + '?waitlistToken=' + token,
    });
  } catch (error) {
    logger.warn({ err: error, businessId, slotId }, 'waitlist notify failed');
  } finally {
    await session.endSession();
  }
}
