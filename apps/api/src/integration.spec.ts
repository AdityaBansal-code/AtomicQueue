import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import express from 'express';
import request from 'supertest';
import { connectDatabase } from './lib/db.js';
import { SlotModel } from './modules/slots/slots.model.js';
import { ServiceModel } from './modules/services/services.model.js';
import { BookingModel } from './modules/bookings/bookings.model.js';
import { claimSlot, releaseExistingHoldForSession, confirmHeldSlot } from './modules/slots/slots.service.js';
import { confirmBooking } from './modules/bookings/bookings.service.js';
import authRoutes from './modules/auth/auth.routes.js';
import publicBusinessRoutes from './modules/tenants/publicBusiness.routes.js';
import { BusinessModel } from './modules/tenants/tenants.model.js';
import { redis } from './lib/redis.js';
import { jobsQueue, queueConnection } from './lib/queue.js';
import { randomInt } from 'node:crypto';

describe('Integration Tests', () => {
  let app: express.Application;

  before(async () => {
    assert.equal(process.env.NODE_ENV, 'test');
    assert.match(process.env.MONGODB_URI ?? '', /^mongodb:\/\/(?:localhost|127\.0\.0\.1):\d+\/atomicqueue_test/i);
    assert.match(process.env.REDIS_URL ?? '', /^redis:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/\d+)?$/);
    await connectDatabase();
    await Promise.all([SlotModel.init(), BookingModel.init(), ServiceModel.init()]);
    app = express();
    app.set('trust proxy', 2);
    app.use(express.json());
    app.post('/debug-ip', (req, res) => { res.json({ ip: req.ip, ips: req.ips }); });
    app.use('/auth', authRoutes);
    app.use(publicBusinessRoutes);
  });

  after(async () => {
    await jobsQueue.close();
    queueConnection.disconnect();
    await mongoose.connection.close();
    redis.disconnect();
  });

  test('Directory cursor pages are bounded, searchable and reversible with stable duplicate names', async () => {
    const owners = Array.from({ length: 9 }, (_, i) => ({
      name: `Test Directory ${i < 2 ? 'A' : String(i)}`,
      slug: `directory-test-${i}-${new mongoose.Types.ObjectId()}`,
      ownerId: new mongoose.Types.ObjectId().toString(),
      timezone: 'UTC',
      cancellationCutoffMinutes: 60,
    }));
    const businesses = await BusinessModel.insertMany(owners);
    await ServiceModel.insertMany(businesses.slice(0, 8).map((business) => ({
      businessId: String(business._id), name: 'Consultation', durationMinutes: 30, price: 0, isActive: true,
    })));
    const page = async (query: Record<string,string>) =>
      request(app).get('/businesses').query({ q: 'Test Directory', limit: '3', ...query });
    const first = await page({});
    assert.equal(first.status, 200);
    assert.equal(first.body.data.length, 3);
    assert.equal(first.body.pagination.previousCursor, null);
    assert.ok(first.body.pagination.nextCursor);
    const second = await page({ cursor: first.body.pagination.nextCursor });
    assert.equal(second.body.data.length, 3);
    assert.ok(second.body.pagination.previousCursor);
    const last = await page({ cursor: second.body.pagination.nextCursor });
    assert.equal(last.body.data.length, 2);
    assert.equal(last.body.pagination.nextCursor, null);
    assert.equal(new Set([...first.body.data, ...second.body.data, ...last.body.data].map(x => x.id)).size, 8);
    assert.equal(last.body.data.some((row: { slug: string }) => row.slug === businesses[8].slug), false);
    const backwards = await page({ before: last.body.pagination.previousCursor });
    assert.deepEqual(backwards.body.data, second.body.data);
    const backToFirst = await page({ before: backwards.body.pagination.previousCursor });
    assert.deepEqual(backToFirst.body.data, first.body.data);
    const invalid = await page({ cursor: first.body.pagination.nextCursor, before: first.body.pagination.nextCursor });
    assert.equal(invalid.status, 400);
    const literal = await page({ q: '.*' });
    assert.equal(literal.body.data.length, 0);
    const exact = await page({ q: 'Test Directory A' });
    assert.equal(exact.body.data.length, 2);
    assert.equal(exact.body.pagination.hasMore, false);
  });

  test('Auth rate limiting', async (t) => {
    // Generate unique IPs for the test
    const subnet = randomInt(1, 254);
    const ipA = '10.'+subnet+'.1.'+randomInt(1, 250);
    const ipB = '10.'+subnet+'.2.'+randomInt(1, 250);
    
    const resDebug = await request(app).post('/debug-ip').set('X-Forwarded-For', ipA);
    console.log('IP Debug:', resDebug.body);
    
    let lastStatusA = 200;
    for (let i = 0; i < 11; i++) {
      const res = await request(app)
        .post('/auth/login')
        .set('X-Forwarded-For', ipA)
        .send({ email: 'test@example.com', password: 'password123' });
      lastStatusA = res.status;
    }
    // Expected 429 Too Many Requests
    assert.equal(lastStatusA, 429, '11th request from IP A should receive 429');

    // Test IP B is unaffected
    const resB = await request(app)
      .post('/auth/login')
      .set('X-Forwarded-For', ipB)
      .send({ email: 'test_b@example.com', password: 'password123' });
    assert.notEqual(resB.status, 429, 'Request from IP B should not be blocked');

    // Test signup has its own counter (IP A can still signup)
    const resSignup = await request(app)
      .post('/auth/signup')
      .set('X-Forwarded-For', ipA)
      .send({ name: 'Test', email: 'new@example.com', password: 'password123' });
    assert.notEqual(resSignup.status, 429, 'Signup should have an independent counter');
  });

  test('Cross-user slot contention', async (t) => {
    const businessId = new mongoose.Types.ObjectId().toString();
    const providerId = new mongoose.Types.ObjectId().toString();
    const serviceId = new mongoose.Types.ObjectId().toString();
    const datetime = new Date(Date.now() + 3_600_000);
    
    await ServiceModel.create({
      _id: serviceId,
      businessId,
      name: 'Test Service',
      durationMinutes: 30,
      isActive: true,
      price: 0
    });

    await SlotModel.create({
      businessId, providerId, providerType: 'staff', serviceId, datetime, durationMinutes: 30, unitIndex: 0, status: 'available'
    });

    const sessions = Array.from({ length: 50 }, (_, i) => `session-${i}`);
    
    const results = await Promise.allSettled(
      sessions.map(sessionId => claimSlot(businessId, providerId, 'staff', serviceId, datetime, sessionId))
    );

    let successes = 0;
    let fails = 0;
    
    for (const res of results) {
      if (res.status === 'fulfilled' && res.value.ok === true) successes++;
      if (res.status === 'fulfilled' && res.value.ok === false) fails++;
    }

    assert.equal(successes, 1, 'Exactly 1 request should succeed');
    assert.equal(fails, 49, 'Exactly 49 requests should fail safely');

    const holds = await SlotModel.find({ businessId, status: 'held' }).lean();
    assert.equal(holds.length, 1, 'Final database state should contain exactly one active hold');
  });

  test('Same-session contention', async (t) => {
    const businessId = new mongoose.Types.ObjectId().toString();
    const providerId = new mongoose.Types.ObjectId().toString();
    const serviceId = new mongoose.Types.ObjectId().toString();
    const datetime = new Date(Date.now() + 3_600_000);
    
    await ServiceModel.create({
      _id: serviceId,
      businessId,
      name: 'Test Service',
      durationMinutes: 30,
      isActive: true,
      price: 0
    });

    await SlotModel.create([
      { businessId, providerId, providerType: 'staff', serviceId, datetime, durationMinutes: 30, unitIndex: 0, status: 'available' },
      { businessId, providerId, providerType: 'staff', serviceId, datetime, durationMinutes: 30, unitIndex: 1, status: 'available' }
    ]);

    const sessionId = 'same-session-contention-test';
    
    const [req1, req2] = await Promise.allSettled([
      (async () => {
        const session = await mongoose.startSession();
        let claim;
        try {
          await session.withTransaction(async () => {
            await releaseExistingHoldForSession(businessId, sessionId, session);
            claim = await claimSlot(businessId, providerId, 'staff', serviceId, datetime, sessionId, undefined, session);
          });
        } finally {
          await session.endSession();
        }
        return claim;
      })(),
      (async () => {
        const session = await mongoose.startSession();
        let claim;
        try {
          await session.withTransaction(async () => {
            await releaseExistingHoldForSession(businessId, sessionId, session);
            claim = await claimSlot(businessId, providerId, 'staff', serviceId, datetime, sessionId, undefined, session);
          });
        } finally {
          await session.endSession();
        }
        return claim;
      })()
    ]);

    const holds = await SlotModel.find({ businessId, heldBySessionId: sessionId, status: 'held' }).lean();
    assert.ok(holds.length <= 1, 'Session should end with at most one active hold');
  });

  test('Double confirmation', async (t) => {
    const businessId = new mongoose.Types.ObjectId().toString();
    const providerId = new mongoose.Types.ObjectId().toString();
    const serviceId = new mongoose.Types.ObjectId().toString();
    const datetime = new Date(Date.now() + 3_600_000);
    const holdVersion = new mongoose.Types.ObjectId().toString();
    
    const slot = await SlotModel.create({
      businessId, providerId, providerType: 'staff', serviceId, datetime, durationMinutes: 30, unitIndex: 0, status: 'held', holdVersion, heldUntil: new Date(Date.now()+300_000), heldBySessionId: 'session'
    });

    const [conf1, conf2] = await Promise.allSettled([
      (async () => {
        const session = await mongoose.startSession();
        let ok = false;
        try {
          await session.withTransaction(async () => {
            ok = await confirmHeldSlot(slot._id.toString(), businessId, holdVersion, session);
          });
        } finally {
          await session.endSession();
        }
        return ok;
      })(),
      (async () => {
        const session = await mongoose.startSession();
        let ok = false;
        try {
          await session.withTransaction(async () => {
            ok = await confirmHeldSlot(slot._id.toString(), businessId, holdVersion, session);
          });
        } finally {
          await session.endSession();
        }
        return ok;
      })()
    ]);

    let successes = 0;
    if (conf1.status === 'fulfilled' && conf1.value === true) successes++;
    if (conf2.status === 'fulfilled' && conf2.value === true) successes++;

    assert.equal(successes, 1, 'Exactly one confirmation request should succeed');

    const confirmedSlot = await SlotModel.findById(slot._id).lean();
    assert.equal(confirmedSlot?.status, 'confirmed', 'Slot should be confirmed');
    assert.equal(confirmedSlot?.holdVersion, undefined, 'Hold version should be cleared');
  });
});
