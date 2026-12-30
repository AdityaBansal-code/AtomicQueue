# AtomicQueue

**Multi-tenant appointment booking with concurrency-safe slot holds.**

Customers book appointments without an account. Business owners and staff manage services, providers, resources, schedules, bookings and waitlists. The main problem I wanted to solve was double-booking when multiple customers claim the same time slot. MongoDB handles that decision, not Redis or an external service.

[**Live application**](https://atomic-queue-web.vercel.app) · [**Recruiter demo**](https://atomic-queue-web.vercel.app/businesses?q=Recruiter%20Demo) · [Source code](https://github.com/AdityaBansal-code/AtomicQueue) · [API health](https://atomicqueue-api.onrender.com/health)

## Explore the demo

The public demo includes three fictional businesses with a rolling seven-day schedule. No login is required.

| Example | What to explore |
| --- | --- |
| [Cedar Wellness Studio](https://atomic-queue-web.vercel.app/b/cedar-wellness-recruiter-demo) | Single-room consultation availability |
| [Northline Learning Lab](https://atomic-queue-web.vercel.app/b/northline-learning-recruiter-demo) | One-to-one tutoring schedule |
| [Slate Meeting Rooms](https://atomic-queue-web.vercel.app/b/slate-meeting-recruiter-demo) | A resource with several bookable units |

1. Open a business, select a service and provider, and browse available appointment times.
2. Select a time to see the five-minute hold countdown. The browser refreshes availability as other users book.
3. Explore the booking form and the waitlist option when a time is fully booked. To confirm a booking, use the local demo or an approved test fixture rather than entering real contact details in the shared demo.

The three businesses offer free sample services, confirmed through the public API. No owner credentials are published. The first request may be slow if the free-tier backend is waking up.

## What it does

- **Customer booking:** searchable business directory, keyset pagination, live appointment availability, five-minute holds, guest confirmation, and magic-link management for email bookings.
- **Business operations:** tenant-scoped services, providers, resources, recurring weekly availability, staff roles, booking outcome tracking, walk-ins, cancellation, and rescheduling.
- **Waitlist:** when a slot opens, the earliest matching entry can receive a private claim token. Other visitors cannot take a reserved unit.
- **Realtime updates:** Socket.IO events per business, with a refresh on reconnect, window focus and every eight seconds.
- **Background processing:** rolling slot generation, hold and reservation expiry, reminders, email notifications, and optional Gemini no-show risk notes.

## Architecture

```mermaid
flowchart TB
    Customer["Customer / staff browser"]

    subgraph Web["Web · Vercel"]
      Frontend["React + Vite"]
    end

    subgraph Backend["Backend · Render"]
      API["Express API<br/>Auth, booking, availability"]
      Jobs["BullMQ queue<br/>Scheduled and post-commit work"]
      Worker["Worker process<br/>Slots, expiry, reminders"]
    end

    Mongo[("MongoDB replica set<br/>Authoritative booking state")]
    Redis[("Redis / Upstash<br/>Sessions, cache, limits, queue")]
    Mail["Resend<br/>Transactional email"]
    AI["Gemini<br/>Optional risk note"]

    Customer --> Frontend
    Frontend -->|"REST requests"| API
    API -->|"Socket.IO updates"| Frontend
    API -->|"Atomic writes + transactions"| Mongo
    API -->|"Sessions, cache and rate limits"| Redis
    API -->|"Enqueue after commit"| Jobs
    Jobs --- Redis
    Jobs -->|"Consume jobs"| Worker
    Worker -->|"Generate, expire, update"| Mongo
    Worker -->|"Schedule follow-ups"| Jobs
    API -.->|"Waitlist notification"| Mail
    Worker --> Mail
    Worker -.-> AI
```

The API and worker run in separate processes with a shared MongoDB database and Redis-backed BullMQ queue. The Vercel frontend proxies API and Socket.IO requests to Render. MongoDB stores the booking state. Redis handles sessions, rate limiting, the directory cache and background jobs. Scheduled jobs run in the worker rather than blocking API requests. If a Socket.IO event is missed, the next availability refresh picks up the change, including changes made by the worker.

### Technology stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS, shadcn/ui components |
| API | Node.js, Express 4, TypeScript, Zod |
| Persistence | MongoDB with Mongoose; replica-set transactions |
| Sessions and jobs | Redis, BullMQ |
| Realtime | Socket.IO |
| External services | Resend email; Gemini risk note (optional) |
| Workspace | npm workspaces, Turborepo |

## How double-booking is prevented

The design uses conditional MongoDB writes rather than Redis TTL locks. Each capacity unit is a separate slot document, so a room with capacity two has two independently claimable units.

```mermaid
sequenceDiagram
    actor A as Customer A
    actor B as Customer B
    participant API as Express API
    participant DB as MongoDB

    Note over A,DB: One remaining capacity unit
    par Concurrent claim
        A->>API: POST /api/bookings/hold
    and Concurrent claim
        B->>API: POST /api/bookings/hold
    end
    API->>DB: Conditional available-to-held update
    API->>DB: Competing conditional update
    DB-->>API: One succeeds, one matches no unit
    API-->>A: 201 + heldUntil
    API-->>B: 409 SLOT_NOT_AVAILABLE
    A->>API: POST /api/bookings/confirm
    API->>DB: Transaction: verify hold and insert booking
    DB-->>API: Commit
    API-->>A: 201 Created
    Note over API,DB: Enqueue side effects only after commit
```

In this example, Customer A wins the race, but either request could succeed first. If there are several available units, the database allows one successful claim for each.

1. **Conditional claim.** A claim updates only a future, available slot. A held unit cannot be claimed until it is released.
2. **Transaction and unique indexes.** If a customer changes slots, releasing their previous hold and claiming the next one happen in a single transaction. Partial unique indexes enforce one active hold per session per business and one confirmed booking per slot per business. A unique provider/time/unit index prevents duplicate slot generation.
3. **Fencing.** Each hold receives a fresh `holdVersion`, session ID and `heldUntil`. The confirm endpoint finds the slot held by that session. A transaction checks the version, expiry and appointment time before confirming the slot and inserting the booking.
4. **Recovery.** Expired holds cannot be confirmed even before the cleanup job runs. A job checks for abandoned holds every minute, and a new claim can also trigger cleanup.
5. **Side effects.** Email, realtime events and job enqueues follow a successful commit. External service failures do not roll back that booking.

Related code: [slot indexes](apps/api/src/modules/slots/slots.model.ts) · [slot state transitions](apps/api/src/modules/slots/slots.service.ts) · [booking service](apps/api/src/modules/bookings/bookings.service.ts) · [booking indexes](apps/api/src/modules/bookings/bookings.model.ts)

## Booking and waitlist lifecycle

```mermaid
flowchart TD
    Available["Available capacity"]
    Held["Held<br/>5-minute window"]
    Confirmed["Confirmed booking"]
    Released["Capacity released"]
    Match{"Matching waitlist<br/>entry claimed?"}
    Reserved["Reserved for one entry<br/>15-minute token window"]

    Available -->|"Conditional guest hold"| Held
    Held -->|"Valid confirmation + transaction"| Confirmed
    Held -->|"Expired / switched slot"| Released
    Confirmed -->|"Cancellation / reschedule"| Released
    Released --> Match
    Match -->|"No eligible reservation"| Available
    Match -->|"FIFO match + transaction"| Reserved
    Reserved -->|"Matching token claims unit"| Held
    Reserved -->|"Reservation expires"| Released
```

A reserved unit is still stored with an available status, plus a waitlist entry and its token. After a slot is released, notifications are best-effort. Once reserved, other guests and staff cannot claim the unit. The reservation and notification state are saved in the same transaction. A customer who claims the reserved unit in time keeps the full five-minute hold even if the notification window ends. Confirmation marks the waitlist entry as converted in the booking transaction.

The worker adds missing future slots at startup and daily at midnight UTC, using each business's timezone to calculate appointment dates. Fixed job IDs prevent duplicate startup jobs. Retries are limited, and a failure in one business does not stop slot generation for the others. Existing bookings are not replaced.

Related code: [waitlist service](apps/api/src/modules/waitlist/waitlist.service.ts) · [rolling scheduler](apps/api/src/rolling-slot-generation.ts) · [worker](apps/api/src/worker.ts)

## Security and reliability

- Staff use opaque session cookies backed by Redis. The API checks business ownership and staff roles instead of trusting tenant IDs from the client.
- Guest booking-management tokens are hashed before storage. The API checks access before retrieving, cancelling or rescheduling a booking.
- Public discovery, booking and waitlist endpoints are rate-limited. Booking and discovery requests are allowed if the Redis limiter fails. Session and authentication checks are separate.
- The realtime gateway resolves a staff session or public business slug server-side. Events scoped to a public business carry only booking-availability data, not customer details.
- Reminders include booking, slot and reminder-version identity, so obsolete or cancelled schedules are skipped.
- Gemini risk notes are optional. Booking works even if the model provider is unavailable.

## Verification

| Evidence | Verified result |
| --- | --- |
| Local regression suite | **27 passing tests:** 19 booking/API integration cases, 6 mocked Gemini cases, 2 scheduler checks |
| GitHub Actions | [Scheduler release CI](https://github.com/AdityaBansal-code/AtomicQueue/actions/runs/52604889481): install, lint, build and tests |
| Production smoke test | One successful hold and one conflict; guest confirmation, booking management, rescheduling, cancellation and owner login |
| Provider smoke | A test booking saved a Gemini risk note. Both confirmation and cancellation emails reached the test inbox. |
| Responsive and dependency audit | Desktop, 390px and 320px public flows checked; no horizontal overflow or JS errors on tested paths. Prior runtime/full dependency audits had zero known advisories. |

The production checks used fictional test data, and the temporary records were removed afterward. These tests verify the listed scenarios, not sustained production traffic. Run dependency audits again before each release.

### Reproduce the tests

CI uses a disposable MongoDB replica set and Redis so transaction tests exercise real databases. The same command covers the scheduler and mocked Gemini responses. Never point test jobs at a production database.

```bash
docker run --rm -d --name aq-test-mongo -p 127.0.0.1:27020:27017 mongo:7 --replSet aqrs --bind_ip_all
docker exec aq-test-mongo mongosh --quiet --eval "rs.initiate({_id:'aqrs',members:[{_id:0,host:'localhost:27017'}]})"
docker run --rm -d --name aq-test-redis -p 127.0.0.1:6381:6379 redis:7-alpine
# Wait until MongoDB reports db.hello().isWritablePrimary.
```

Set the environment variables below (Bash syntax, or `$env:NAME = 'value'` in PowerShell):

```bash
export NODE_ENV=test
export MONGODB_URI='mongodb://127.0.0.1:27020/atomicqueue_test_local?replicaSet=aqrs&directConnection=true'
export REDIS_URL='redis://127.0.0.1:6381/0'
export FRONTEND_URL='http://127.0.0.1:8020'
export SESSION_COOKIE_SECRET='local-test-only-secret'
export DOTENV_CONFIG_PATH='/tmp/atomicqueue-no-dotenv'
npm run test --workspace=@queueless/api
```

With the API running against an isolated demo environment:

```bash
node scripts/concurrency-demo.mjs http://localhost:4000 8
npm run lint
npm run build
npm audit
```

The concurrency script creates a test tenant and sends simultaneous hold requests. It checks that the number of successful claims equals the available capacity. Do not run it against the shared public demo. Other [scripts](scripts/) exercise hold expiry, one-hold-per-session behavior and waitlist reservations. The [CI workflow](.github/workflows/ci.yml) documents the exact build and test environment.

## Getting started

### Repository layout

```text
apps/
  api/            Express API, Socket.IO and BullMQ worker
  web/            React + Vite frontend (customer and staff)
packages/
  shared-types/   Shared TypeScript contracts
scripts/          Concurrency checks, smoke tests and local demo seed
docs/             Deployment runbook
.env.example      Environment template
```

### Prerequisites and configuration

- Node.js 24 (matches CI)
- npm, MongoDB replica set (local or Atlas), and Redis
- Resend account for production email, plus a Gemini API key if you want risk notes

```bash
git clone https://github.com/AdityaBansal-code/AtomicQueue.git
cd AtomicQueue
npm ci
cp .env.example apps/api/.env
```

In PowerShell, replace the final command with `Copy-Item .env.example apps/api/.env`.

Set the API and worker environment using [`.env.example`](.env.example). The database must support transactions.

| Variable | Purpose |
| --- | --- |
| `MONGODB_URI` | Replica-set connection for slots and bookings |
| `REDIS_URL` | Shared Redis connection for sessions, cache and BullMQ |
| `SESSION_COOKIE_SECRET` | Unique signing secret (at least 16 characters in production) |
| `FRONTEND_URL` | Web origin for CORS and outbound links |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | Required in production, optional with console logging in development |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Optional risk notes (default model `gemini-3.5-flash-lite`) |

Never commit real credentials. Use a TLS Redis connection and a long, high-entropy cookie secret in production. For reproducible builds, use the npm version pinned in package.json.

### Run locally

```bash
npm run dev
```

The Vite frontend runs at [localhost:5173](http://localhost:5173); the API defaults to port 4000. Start the worker in a second terminal:

```bash
npm run worker --workspace=@queueless/api
```

To populate a fresh local demo, use the same isolated test setup above with a fresh MongoDB database name such as `atomicqueue_demo_local`, an isolated Redis database, and `NODE_ENV=test`, then run:

```bash
node --import tsx scripts/seed-local-demo.mts
```

The seed script refuses to run against non-local services or a non-empty demo database. It prints the fictional businesses, their routes and local-only owner login details. Start the API and worker against the same demo environment.

## Deployment

[Deployment runbook](docs/deployment-checklist.md) · [Vercel routing configuration](apps/web/vercel.json)

The frontend runs on Vercel. The Express API and BullMQ worker run on Render. Vercel proxies both `/api/*` and `/socket.io/*` to the backend. The API can also serve the built frontend for a single-origin deployment.

```bash
npm ci
npm run build
npm run start --workspace=@queueless/api  # Linux: starts both worker and API
```

Before releasing, verify replica-set support and the required indexes, check `/health` for MongoDB and Redis, check the worker separately, and run an isolated smoke test. Do not mix incompatible API and worker versions, clear queued jobs, or rewrite historical bookings during rollout.

## Known limitations

- **No transactional outbox.** Follow-up emails, realtime events and queue enqueues occur after commit. If an enqueue fails, the booking remains valid but may miss the follow-up. The failure is logged.
- **Realtime and worker availability.** The browser refreshes availability to recover missed socket events. An abandoned hold can remain visibly held until the minute sweep, but expired holds cannot be confirmed. The API health endpoint covers MongoDB/Redis readiness, not the worker's per-job health.
- **Load and monitoring.** Concurrent claims have been integration-tested. Sustained production load, multiple Socket.IO instances and dedicated worker monitoring still need testing or development.
- **Model uncertainty.** Gemini's no-show note is an advisory heuristic, not a validated prediction. Provider quotas and free-tier hosting may affect latency.
- No license file is included yet.
