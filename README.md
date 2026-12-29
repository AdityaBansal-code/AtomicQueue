# AtomicQueue

A multi-tenant appointment booking platform. Customers pick a time slot on a business's public page and confirm it without creating an account. The backend is designed so that two people cannot end up holding or booking the same slot at the same time.

**Live:** https://atomic-queue-web.vercel.app (the deployed demo may lag local changes)

**Try the recruiter demo:** [Browse the three fictional demo businesses](https://atomic-queue-web.vercel.app/businesses?q=Recruiter%20Demo) (no account needed). These are free sample services with a rolling seven-day schedule.

- [Cedar Wellness Studio](https://atomic-queue-web.vercel.app/b/cedar-wellness-recruiter-demo) - a 30-minute consultation, one room.
- [Northline Learning Lab](https://atomic-queue-web.vercel.app/b/northline-learning-recruiter-demo) - a one-hour tutoring session, one study space.
- [Slate Meeting Rooms](https://atomic-queue-web.vercel.app/b/slate-meeting-recruiter-demo) - a one-hour booking with two parallel capacity units.

Explore availability and start a hold to experience the five-minute confirmation window without submitting contact information. If completing a demo booking, choose Phone and use a fictional number rather than sending mail to a made-up email address. The public demo uses fictional businesses; no owner credentials are published.

![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-green.svg)
![Turborepo](https://img.shields.io/badge/Turborepo-2.x-red.svg)

## Contents

- [Features](#features)
- [How double-booking is prevented](#how-double-booking-is-prevented)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
- [Testing](#testing)
- [Deployment](#deployment)
- [Known limitations](#known-limitations)
- [License](#license)

## Features

- **Business discovery:** searchable, six-result forward/backward keyset pages with URL-backed navigation; no endless list.
- **Public booking page per business:** customers view live availability, hold a slot and confirm it with a short form.
- **Slot holds:** choosing a slot places a five-minute hold; the hold must still be valid when the booking is confirmed.
- **Reschedule and cancel** flows for confirmed bookings.
- **Waitlist:** customers can join a waitlist for a full slot. When a slot is released, the earliest waiting entry (first come, first served) is notified and the slot is reserved for them.
- **Real-time availability:** slot changes are pushed to connected clients over Socket.IO, scoped to the business being viewed.
- **Multi-tenant model:** each business owns its services, providers, resources, availability and slots. Staff accounts have a separate, more limited role from owners.
- **Background jobs (BullMQ):** rolling seven-day slot generation catches up at worker startup and daily; expiry of stale holds, reminder and notification emails, optional no-show scoring.
- **Optional AI no-show risk note:** if a Gemini API key is configured, a background job adds a risk note to bookings. With no key it does nothing.
- **Email through Resend**, or logged to the console when no key is configured.

## How double-booking is prevented

MongoDB is the source of truth for slots, holds and bookings. Redis is not used to decide who holds a slot.

1. **One atomic claim.** Taking a hold is a single conditional update: it moves a slot from `available` to `held` only if it is still `available`, so concurrent requests for the same slot cannot both succeed. The loser receives a `409`.
2. **Capacity as unit documents.** A slot with capacity *N* is stored as *N* separate unit documents, so each claim still targets one document.
3. **Fencing token.** Each hold gets a fresh `holdVersion`, the owning session id and an expiry time. Confirming a booking must present the matching `holdVersion`; a late confirm on a slot that was released and re-claimed fails with `409 SLOT_HOLD_EXPIRED`.
4. **Transactions.** Claiming a hold and finalising a confirmation run inside MongoDB transactions, which is why the database must be a replica set.
5. **Database constraints.** Partial unique indexes enforce one active hold per session and one confirmed booking per slot.
6. **Side effects after commit.** Realtime events, emails and background-job enqueues happen after the transaction commits, so a failure there does not undo a confirmed booking.
7. **Expiry.** Abandoned holds are released lazily when a slot is contended and by a background job that sweeps expired holds every minute.

Redis is used for: login/magic-link rate limiting (atomic Lua `INCR` + `EXPIRE`), sessions, a short-lived cache, and the BullMQ queues.

## Architecture

```text
Browser (React)  <--- HTTP + Socket.IO --->  Express API (apps/api)
                                                |         |
                                                |         +--> Redis: sessions, rate limits, cache, BullMQ queues
                                                v
                                             MongoDB (replica set): slots, bookings, tenants, waitlist
                                                ^
                         BullMQ worker (same codebase, separate process): slot generation, hold expiry, emails, no-show scoring
```

## Tech stack

| Layer | Technology |
| :--- | :--- |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS, shadcn/ui components |
| API | Node.js, Express 4, TypeScript, Zod validation |
| Database | MongoDB with Mongoose (transactions require a replica set) |
| Sessions, rate limiting, queues | Redis (e.g. Upstash), BullMQ |
| Real time | Socket.IO |
| Email | Resend (optional) |
| AI (optional) | Google Gemini, default model `gemini-3.5-flash-lite` |
| Monorepo | npm workspaces and Turborepo |

## Project structure

```text
apps/
  api/            Express API, Socket.IO server and the BullMQ worker (src/server.ts, src/worker.ts)
  web/            React + Vite frontend
packages/
  shared-types/   TypeScript types shared by API and web
scripts/          Concurrency demo, smoke tests and other utility scripts
.env.example      Environment variable template (copy to apps/api/.env)
```

## Getting started

### Prerequisites

- Node.js 20 or newer (the CI workflow runs Node 24)
- A MongoDB **replica set** (MongoDB Atlas works; a standalone server does not support transactions)
- A Redis instance (local, Docker, or an Upstash `rediss://` URL)

### Install and configure

```bash
git clone https://github.com/AdityaBansal-code/AtomicQueue.git
cd AtomicQueue
npm install
cp .env.example apps/api/.env
```

Edit `apps/api/.env`. The required values are `MONGODB_URI`, `REDIS_URL` and `SESSION_COOKIE_SECRET`. `GEMINI_API_KEY`, `RESEND_API_KEY` and `RESEND_FROM_EMAIL` are optional in development. In production, startup fails if the session secret is left at the placeholder, or if the Resend variables are missing.

### Run locally

```bash
npm run dev
```

This starts the API (default port 4000) and the Vite dev server at http://localhost:5173, which proxies `/api` to the API. To run pieces separately:

```bash
npm run dev --workspace=@queueless/api      # API only
npm run dev --workspace=web                 # frontend only
npm run worker --workspace=@queueless/api   # BullMQ worker
```

## Testing

- **Integration tests:** `apps/api/src/integration.spec.ts` covers cross-user slot contention, same-session contention, double confirmation and auth rate limiting. It uses Node's test runner and needs a MongoDB replica set and Redis.
- **Concurrency demo:** `scripts/concurrency-demo.mjs [baseUrl] [racers]` fires simultaneous hold requests at one slot and checks that only the available capacity succeeds (the rest get `409 SLOT_NOT_AVAILABLE`). It needs a running API.

  ```bash
  node scripts/concurrency-demo.mjs                        # http://localhost:4000, 8 racers
  node scripts/concurrency-demo.mjs https://your-deployment 12
  ```
- **Other scripts** in `scripts/` cover hold expiry, session holds, waitlist behaviour and a staging smoke test that creates a disposable tenant (never run it against real customer data).
- **CI** (`.github/workflows/ci.yml`) runs install, lint, build and the integration tests against disposable local MongoDB and Redis.

## Deployment

See the [deployment runbook](docs/deployment-checklist.md) for current hosting, read-only data checks, isolated staging verification, release order, and rollback instructions. The production smoke-test script creates data; do not run it against live tenants.

Production can be single-origin (the API serves `apps/web/dist`) or the existing Vercel web deployment can proxy API/Socket.IO requests to Render. The browser uses same-origin /api URLs in both cases.

```bash
npm run build
npm run start --workspace=@queueless/api   # starts the worker and the server
```

Use a replica-set MongoDB URI and a TLS Redis URL, set a strong `SESSION_COOKIE_SECRET`, and set `FRONTEND_URL` to the deployed origin so links in emails resolve. See the production checklist at the top of `.env.example`.

## Known limitations

- **No transactional outbox.** Realtime events, emails and queue jobs are sent after the booking transaction commits. If enqueueing a job fails, the failure is logged but not retried, so a confirmed booking can occasionally miss its follow-up job or email. A transactional outbox would close this gap and is not implemented.
- **Integration coverage.** CI starts isolated MongoDB and Redis and runs the booking invariants; the browser demo and manual failure drills still require an explicit run.
- **Expiry delay.** An expired hold on a slot nobody else tries to claim can still show as held for up to about a minute, until the next expiry sweep.
- **Optional features** (Gemini no-show notes, Resend email) do nothing unless configured.
- **Stale comment:** the `REDIS_URL` comment in `.env.example` still mentions "booking holds". Holds live in MongoDB; Redis is not used for them.

## License

No license file is currently included in this repository.


### Booking invariants and local review

- MongoDB is authoritative: a claim and a confirmation both require a future appointment; the confirmation additionally requires a valid hold expiry and fencing version.
- Staff walk-in confirmation and booking insert are one MongoDB transaction. Reschedule and walk-in never consume capacity reserved by a waitlist.
- Reservation and FIFO notification state commit together. Successful confirmation converts the reserved entry; an active five-minute hold survives the notification timeout. Public availability excludes reserved units except for their token holder.
- Weekly templates reject invalid/overlapping windows. Generation additionally checks real half-open slot intervals, not just duplicate start times. Existing already-generated overlaps need review before deploying a migration; the app does not silently delete booked slots.
- Browser availability refetches on socket events, reconnect/focus and an eight-second backstop, including worker-side changes. Reminder jobs use booking/slot/version identity and ignore cancelled or obsolete schedules.
- API readiness checks MongoDB and Redis. Worker/job monitoring and a transactional outbox remain future production work.

Run the regression tests with a dedicated localhost replica set and Redis (never a production database):

```bash
docker run --rm -d --name aq-test-mongo -p 127.0.0.1:27020:27017 mongo:7 --replSet aqrs --bind_ip_all
docker exec aq-test-mongo mongosh --quiet --eval "rs.initiate({_id:'aqrs',members:[{_id:0,host:'localhost:27017'}]})"
docker run --rm -d --name aq-test-redis -p 127.0.0.1:6381:6379 redis:7-alpine
# Wait for the replica set to become primary before testing.
# Export NODE_ENV=test, MONGODB_URI=mongodb://127.0.0.1:27020/atomicqueue_test_local?replicaSet=aqrs&directConnection=true,
# REDIS_URL=redis://127.0.0.1:6381/0, FRONTEND_URL=http://localhost:8020,
# SESSION_COOKIE_SECRET=local-test-only-secret, DOTENV_CONFIG_PATH=/tmp/atomicqueue-no-dotenv
npm run test --workspace=@queueless/api
```

The regression suite verifies expiry before sweeping, past-slot rejection, transactional walk-in rollback, reservation and reschedule rules, overlap validation/generation, token-visible capacity, FIFO state, and stale reminder guards. The local candidate passed all 18 integration tests; remote CI still needs to run. A browser check covered guest hold/confirm, magic-link management, rescheduling, cancellation, and owner login with a separate browser watching availability. Local demo seeding is restricted to a fresh localhost database named `atomicqueue_demo*`; no production data is changed. Set the isolated test environment above, switch only the database name to a fresh `atomicqueue_demo_local`, use a separate Redis database, then run `node --import tsx scripts/seed-local-demo.mts` from the repository root. Start the API and worker against the same demo database. The fixture creates three fictional businesses (Cedar Wellness Studio, Northline Learning Lab, and Slate Meeting Rooms) and prints their public routes. Use their seeded local-only owner accounts for the dashboard; the fixture must never be used against a hosted environment. A deployed upgrade must re-check existing overlapping/reserved data and older queued reminder payloads (legacy reminder jobs without booking/version identity are skipped).
