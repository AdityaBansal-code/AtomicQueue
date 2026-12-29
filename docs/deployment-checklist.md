# Deployment runbook

This release changes booking invariants, waitlist ownership, and reminder scheduling. It introduces no new required service, collection, or frontend environment variable. It **does** change the meaning of existing slot/waitlist records and adds `Booking.reminderVersion` (defaults to zero on newly created bookings). Do not deploy a mixed old/new API and worker against the live queue for an extended period.

## Hosting and configuration

| Component | Current repository configuration | Verify before release |
| --- | --- | --- |
| Web | https://atomic-queue-web.vercel.app; `apps/web/vercel.json` proxies `/api/*` and `/socket.io/*` to Render | Vercel root/build config resolves npm workspace and `apps/web/dist`; direct page routes work |
| API | https://atomicqueue-api.onrender.com; direct `GET /health` | Render build from repo root: `npm ci && npm run build`; run `npm run start --workspace=@queueless/api` on Linux |
| Worker | `apps/api/dist/worker.js`, started by the API workspace start command | Confirm both processes actually run and the worker logs its queue-ready event and recurring schedules; use a separately supervised worker when hosting permits |
| MongoDB | Mongoose, replica-set transactions | Atlas/replica-set, indexes intact, backup or snapshot and restore path confirmed |
| Redis | ioredis + BullMQ shared by API and worker | TLS URL in production, same instance/database, sustainable limits, persistence/appropriate eviction policy |

Required names for **both API and worker**: `NODE_ENV` (production), `MONGODB_URI`, `REDIS_URL`, `FRONTEND_URL` (canonical Vercel origin unless deliberately serving same-origin on Render), `SESSION_COOKIE_SECRET`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`. Render provides `PORT`; leave optional `BIND_HOST` unset so it binds to 0.0.0.0. Optional `SESSION_TTL_SECONDS`, `MAGIC_LINK_TTL_SECONDS`, `GEMINI_API_KEY`, `GEMINI_MODEL`. Keep the existing secret stable across deploys; rotating it invalidates sessions. Never place credentials in source, screenshots, or console output. No frontend API-origin variable is needed because the browser uses relative paths.

## Read-only production preflight

Before switching traffic, take a backup and ask the DB owner to run the following with a read-only account against the intended database. The query uses MongoDB 5.0+ window functions, prints only counts, and was validated against a disposable demo replica set. It changes nothing. Confirm the collection names first; use a quiet time, and stop if a query times out. The `futureConfirmedSlotWithoutConfirmedBooking` count can also represent a legitimately marked-completed/no-show future appointment; inspect business context rather than automatically deleting it.

```javascript
const now = new Date();
const count = (collection, pipeline) =>
  db.getCollection(collection).aggregate([...pipeline, {$count:"n"}], {maxTimeMS:15000}).toArray()[0]?.n ?? 0;
const activeSlots = {datetime:{$gte:now}, status:{$in:["available","held","confirmed","blocked"]}};
const confirmedLookup = {$lookup:{from:"slots", let:{id:"$slotId",b:"$businessId"}, pipeline:[
  {$match:{$expr:{$and:[{$eq:[{$toString:"$_id"},"$$id"]},{$eq:["$businessId","$$b"]}]}}},
  {$project:{_id:1,status:1,datetime:1}}
],as:"slot"}};
const reservationLookup = {$lookup:{from:"waitlistentries", let:{id:"$reservedForWaitlistEntryId",b:"$businessId"},pipeline:[
  {$match:{$expr:{$and:[{$eq:[{$toString:"$_id"},"$$id"]},{$eq:["$businessId","$$b"]}]}}},
  {$project:{_id:1,status:1,desiredServiceId:1,desiredProviderId:1,notifiedAt:1}}
],as:"entry"}};
const result={
  confirmedBookingMissingConfirmedSlot:count("bookings", [{$match:{status:"confirmed"}},confirmedLookup,{$match:{"slot.status":{$ne:"confirmed"}}}]),
  futureConfirmedSlotWithoutConfirmedBooking:count("slots", [{$match:{datetime:{$gte:now},status:"confirmed"}},
    {$lookup:{from:"bookings",let:{id:{$toString:"$_id"},b:"$businessId"},pipeline:[
      {$match:{$expr:{$and:[{$eq:["$slotId","$$id"]},{$eq:["$businessId","$$b"]},{$eq:["$status","confirmed"]}]}}},
      {$project:{_id:1}}],as:"booking"}},{$match:{"booking.0":{$exists:false}}}]),
  malformedHeldSlots:db.slots.countDocuments({status:"held",$or:[{heldUntil:null},{heldBySessionId:null},{holdVersion:null}]},{maxTimeMS:15000}),
  staleHolds:db.slots.countDocuments({status:"held",heldUntil:{$lte:now}},{maxTimeMS:15000}),
  futureSlotOverlap:count("slots",[{$match:activeSlots},
    {$set:{group:{businessId:"$businessId",providerId:"$providerId",providerType:"$providerType",unitIndex:"$unitIndex"},end:{$dateAdd:{startDate:"$datetime",unit:"minute",amount:"$durationMinutes"}}}},
    {$setWindowFields:{partitionBy:"$group",sortBy:{datetime:1},output:{previousMaxEnd:{$max:"$end",window:{documents:["unbounded",-1]}}}}},
    {$match:{$expr:{$gt:["$previousMaxEnd","$datetime"]}}}]),
  invalidOrOverlappingTemplateWindow:count("provideravailabilities",[
    {$unwind:"$weeklyWindows"},{$set:{group:{businessId:"$businessId",providerId:"$providerId",providerType:"$providerType",day:"$weeklyWindows.dayOfWeek"},start:"$weeklyWindows.startTime",end:"$weeklyWindows.endTime"}},
    {$setWindowFields:{partitionBy:"$group",sortBy:{start:1},output:{previousMaxEnd:{$max:"$end",window:{documents:["unbounded",-1]}}}}},
    {$match:{$expr:{$or:[{$gte:["$start","$end"]},{$gt:["$previousMaxEnd","$start"]}]}}}]),
  inconsistentFutureReservations:count("slots",[{$match:{datetime:{$gte:now},$or:[{reservedForWaitlistEntryId:{$ne:null}},{reservedForWaitlistToken:{$ne:null}}]}},reservationLookup,
    {$match:{$or:[{reservedForWaitlistEntryId:null},{reservedForWaitlistToken:null},{status:{$nin:["available","held"]}},{"entry.status":{$ne:"notified"}},{$expr:{$ne:[{$first:"$entry.desiredServiceId"},"$serviceId"]}},{$expr:{$and:[{$ne:[{$ifNull:[{$first:"$entry.desiredProviderId"},null]},null]},{$ne:[{$first:"$entry.desiredProviderId"},"$providerId"]}]}}]}}]),
  notifiedEntriesWithoutReservation:count("waitlistentries",[{$match:{status:"notified"}},
    {$lookup:{from:"slots",let:{id:{$toString:"$_id"},b:"$businessId"},pipeline:[
      {$match:{$expr:{$and:[{$eq:["$reservedForWaitlistEntryId","$$id"]},{$eq:["$businessId","$$b"]},{$in:["$status",["available","held"]]}]}}},{$project:{_id:1}}],as:"reservation"}},{$match:{"reservation.0":{$exists:false}}}]),
  duplicateReservationEntries:count("slots",[{$match:{reservedForWaitlistEntryId:{$ne:null}}},{$group:{_id:{businessId:"$businessId",entryId:"$reservedForWaitlistEntryId"},n:{$sum:1}}},{$match:{n:{$gt:1}}}]),
  oldConfirmedBookingVersions:db.bookings.countDocuments({status:"confirmed",reminderVersion:{$exists:false}},{maxTimeMS:15000})
};
printjson(result);
```

In addition, compare index definitions (using `db.slots.getIndexes()` and `db.bookings.getIndexes()`) with the schemas:

- Slots: unique `businessId,providerId,providerType,datetime,unitIndex`; unique partial `businessId,heldBySessionId` for held slots with a string session ID.
- Bookings: unique partial `businessId,slotId` for confirmed bookings; unique partial `accessTokenHash` for existing access-token hashes.

Interpretation:

- Non-zero overlap, invalid template, malformed held slot, mismatch, or reservation counts: inspect affected rows with the DB owner and explicitly agree remediation **before** deployment. Do not clear reservations, cancel or delete bookings, or regenerate slots automatically. Existing historical records are not silently rewritten by this release. Adjacent intervals and distinct capacity units are valid; overlaps on the same capacity unit are not.
- Small `staleHolds` counts can occur between sweep ticks; confirm the queue worker is healthy, rerun after a minute, and investigate persistent stale holds. An expired held slot is not valid for confirmation even before cleanup.
- Review existing waiting/delayed/active `send-reminder-email` jobs in the queue via a read-only operator view, reporting counts of payloads missing `bookingId`, `slotId`, or numeric `reminderVersion` only. Do not print payloads (they contain contact details). New worker intentionally ignores these legacy reminders. Decide whether skipping them is acceptable or arrange an approved, deduplicated reschedule of only still-confirmed future appointments. No blanket Redis flush or queue cleanup.
- Existing bookings with missing reminderVersion do not require a destructive schema migration. Record the count; versioned reminder jobs become valid when created/rescheduled by new code. An explicit backfill, if wanted, must be approved separately.

## Staging proof and release order

1. Review only intended staged changes, use `git diff --ignore-space-at-eol` to separate line-ending churn from behavior. Keep the old deploy IDs/commit and environment values on record (not in the repository). Confirm remote CI passes the MongoDB replica-set + Redis integration suite before promoting.
2. Test the exact candidate build on isolated staging MongoDB/Redis and use a permitted test email inbox only. Never use a real customer's email. `npm ci && npm run lint && npm run build`; then run the integration tests with the dedicated test environment documented in README. The current local suite passed 27/27 (19 booking/API integrations, six mocked Gemini checks, two scheduler checks); remote CI has not yet run for this candidate.
3. With staging, run the browser acceptance path: browse the directory, select a service/provider/future day, hold in one browser and observe availability in another, confirm with a test inbox, open/manage the magic link, reschedule (verify old slot frees), cancel, log in as owner, and inspect worker logs. Verify both email delivery and cancellation/reschedule cutoff. Exercise expired hold, concurrent claims, and waitlist claim via tests, not a public multi-tenant production account. The existing `scripts/production-smoke-test.mjs` creates accounts, services, schedules and bookings; despite its filename it is **staging-only unless explicit permission and a disposable production tenant are provided**.
4. Deploy backend and worker together, preferably during a quiet period with writes paused briefly. If the current Render service co-hosts them, make sure the deploy actually restarts both. Validate direct Render `GET /health` returns HTTP 200 and JSON `{status:"ok",database:"connected",redis:"connected"}`; verify the worker ready log and expiry scheduler separately. This is dependency readiness, not a guarantee every job succeeded.
5. Deploy the Vercel web candidate only after the new backend is healthy (new frontend uses `x-waitlist-token` and `reservedForYou`). Verify web root, `/businesses`, a known public business detail, `GET /api/businesses` and a Socket.IO handshake; Vercel `/api/health` is not implemented and `/health` may return the SPA, so use the direct Render health check. Websocket upgrades through a proxy may be unavailable: verify Socket.IO polling/event delivery; public availability has focus/reconnect/eight-second polling fallback.
6. Production smoke remains read-only by default: HTTP 200 and real JSON from API directory and health; public page loads; no frontend exceptions; worker job-ready and recurring sweep observed; no spike in booking 5xx/conflicts or failed jobs. Do not create demo data in production without separate approval. Keep local demo/test fixture records out of the live directory.

## Optional provider preflight

- Gemini: retain a restricted API/authorization key and an explicitly supported model. The default is `gemini-3.5-flash-lite` (Google retired `gemini-1.5-flash` on September 29, 2025). Existing deployed `GEMINI_MODEL` overrides are not changed by the application default; check the configured model name and whether a key is present, without revealing the key. Missing key, provider HTTP error and empty output are separately logged and do not affect booking correctness. See [Gemini release notes](https://aistudio.google.com/docs/changelog#09-29-2025) and [model documentation](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite).
- Resend: check whether `RESEND_API_KEY` is active and authorized to send, and whether the `RESEND_FROM_EMAIL` domain is verified. Do not use made-up email recipients (such as example.com), which Resend can reject. For an explicitly authorized provider delivery simulation, use a uniquely labelled `delivered+atomicqueue-qa@resend.dev` address as documented by [Resend test emails](https://resend.com/docs/dashboard/emails/send-test-emails); this consumes quota and simulates delivery, not a real inbox receipt. For true magic-link inbox verification, use an explicitly authorized test inbox, not any existing customer's address.

## Rollback and stop conditions

Stop if API readiness fails, valid booking confirmation/cancellation fails, reservations look inconsistent, worker is not running, repeated job failures spike, or frontend sends unsupported request shapes. Revert the web deployment to the prior known-good version and deploy the previous API/worker revision together; revisit queue compatibility before resuming writes. Older worker versions do not enforce the new stale-reminder guard, and reverting code does not revert committed booking changes. During rollback, pause new booking activity if necessary and have the operator review pending versioned jobs before allowing the old worker to consume them. Do not restore an old Mongo backup over newer customer bookings or clear Redis to fix an application rollback. If old/new state cannot safely coexist, prefer a maintenance window and approved forward fix. Verify previous health and public routes afterward.

## Rolling slot horizon

The existing seven-day generation keeps the same stable daily BullMQ scheduler ID. On each worker start a second fixed-ID immediate catch-up job is queued; simultaneous worker boots coalesce it. Both use three attempts with exponential backoff. A failed business does not skip later businesses, and retrying is safe because generation only inserts missing future units under the existing uniqueness and overlap guards. The schedule trigger is UTC; appointment times are computed in each tenant's configured timezone. This does not regenerate deleted/disabled availability or replace held, confirmed, reserved or otherwise existing slots.

## Evidence (local, not production)

- Six fully mocked Gemini client tests verify supported default, key header, visible response text, optional fallback and credential-safe logging. No provider call was made.
- Eight regression failures reproduced before fixes, then 18/18 integration tests passed on an actual local Mongo replica set and Redis.
- Headless browser: desktop/mobile public directory, live hold-to-waitlist update across two browsers, form focus during polling, guest confirmation, magic link, reschedule releases old slot, cancellation, and owner dashboard. No page errors on checked paths.
- Runtime and development-inclusive dependency audits both returned zero known vulnerabilities after compatible, non-forced lockfile remediation and a clean npm ci. MongoDB/Redis regression tests, lint and build were rerun with the exact patched lock. Initial JavaScript bundle reduced from about 779 kB to 416 kB uncompressed by loading dashboard chart code separately.
- The local read-only preflight returned zero for all ten recorded checks on curated demo data.
- Not demonstrated yet: production email delivery, remote CI, production database consistency, hosting build settings and worker logs, or deployment of candidate changes.

