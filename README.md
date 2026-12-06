# Reliable Webhook Processor

A small service that accepts webhook events over HTTP, stores them, and processes them with
background workers that survive duplicate deliveries, transient failures and worker crashes.

Stack: TypeScript, NestJS (API and workers), Next.js (operations page), PostgreSQL. No Redis;
Postgres is the queue.

## Quick start

**Prerequisites.** Docker with Compose v2 (Docker Desktop on Mac/Windows; on Windows it needs the
WSL 2 backend). Node.js 26 and npm are only needed to run the tests and demo scripts on the host.
No `.env` file is required; every setting has a default.

```
git clone <repo> && cd <repo>
docker compose up -d
```

Starts six containers: `db` (Postgres 17), `migrate` (one-shot, applies the schema and exits),
`api`, `webhook-worker-1`, `webhook-worker-2`, `web`. The first run builds four images and takes a
few minutes; later runs start in seconds. Drop `-d` to keep the logs in the foreground and use a
second terminal for everything below. After changing code, use `docker compose up -d --build`.

| What | Where |
|---|---|
| Operations page | http://localhost:3001 |
| API | http://localhost:3000 (`GET /health` returns `{"status":"ok"}`) |
| Postgres | `localhost:5433`, user `postgres`, password `postgres`, database `webhooks` |

Postgres is exposed on 5433 rather than 5432 so it does not collide with a locally installed
Postgres. Override any port with `DB_PORT`, `API_PORT`, `WEB_PORT` in the environment.

Useful while it runs:

```
docker compose ps -a                               # db healthy, migrate exited (0), the rest up
docker compose logs -f worker-1 worker-2           # watch successes, retries, crashes, releases
docker compose exec db psql -U postgres -d webhooks -c "select event_id, status, attempt_count, locked_by from webhook_events order by received_at desc limit 20"
docker compose exec db psql -U postgres -d webhooks -c "select * from processed_orders order by processed_at desc limit 20"
docker compose down                                # stop; add -v to also delete the data
```

### Using the operations page

http://localhost:3001 lists the newest 200 events, refreshing every 3 seconds. The form at the
top posts an event: **new id** picks a fresh event id, **simulate** offers the four documented
behaviours plus **custom…** for anything else, and the response (`202 accepted` or
`202 duplicate`) shows beside the button. The status column names the worker holding an event
while it is processing, attempts reads `used / budget`, clicking a row expands its attempt history,
the links under the title filter by status, and dead events get a **retry** button.

### Sending events with curl

```
curl -X POST localhost:3000/webhooks -H 'content-type: application/json' \
  -d '{"eventId":"evt_1","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
```

Twenty simultaneous deliveries of the same event:

```
for i in $(seq 20); do curl -s -o /dev/null -w '%{http_code} ' -X POST localhost:3000/webhooks \
  -H 'content-type: application/json' -d '{"eventId":"evt_dup","type":"order.created","data":{"orderId":"ORD-1"}}' & done; wait; echo
```

Windows PowerShell aliases `curl` to `Invoke-WebRequest` and mangles the quoting; use the page or
`Invoke-RestMethod -Method Post -Uri http://localhost:3000/webhooks -ContentType 'application/json' -Body '<json>'`.

### Running the tests

```
npm install
npm test                    # builds packages/shared, then runs every workspace
npm test -w apps/worker     # one workspace (needs packages/shared built once)
```

Postgres must be up (`docker compose up -d db migrate` is enough). The suite creates and migrates a
separate `webhooks_test` database on the same server, so it never interferes with the live stack.
It connects to `localhost:5433` by default; set `TEST_DATABASE_URL` if `DB_PORT` was changed.

### Running the demo scenarios

```
npm run demo                              # all six in sequence, about four minutes
npm run demo -- crash                     # one scenario
npm run demo -- duplicate burst           # any subset
```

Needs the full stack running, `npm install` done, and the `docker` CLI on the path (the crash
scenario runs `docker kill`; the burst scenario counts rows through `docker compose exec`). Each
run uses fresh event ids, so scripts can be repeated without cleaning up. Details in
[Demonstrations](#demonstrations).

## API

| Method and path | Request | Response |
|---|---|---|
| `POST /webhooks` | `{ eventId, type, data: { orderId?, customerId?, simulate?, ... } }` | `202 { eventId, duplicate: boolean }` for new and repeated deliveries alike; `400` with field errors for an invalid body |
| `GET /events?status=&limit=&offset=` | optional status filter; limit 1–200 (default 50) | `{ items, total, limit, offset }`, newest first |
| `GET /events/:eventId` | | the event with `attempts[]` ordered by attempt number; `404` if unknown |
| `POST /events/:eventId/retry` | | `200` with the updated event; `409` if the event is not dead; `404` if unknown |
| `GET /health` | | `{ status: "ok" }` |

## Architecture

```
POST /webhooks ──▶ webhook_events (INSERT ... ON CONFLICT DO NOTHING) ──▶ 202
                          │
          ┌───────────────┴───────────────┐
      worker-1                        worker-2        each runs WORKER_CONCURRENCY loops
          │                               │
   claim one row: WITH candidate AS (SELECT ... FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE ... FROM candidate
   sets status=processing, locked_by, lease_token (new uuid), lease_expires_at, attempt_count+1
          │
   run the business action (honours data.simulate), heartbeat extends the lease every LEASE/3
          │
   one transaction: UPDATE webhook_events ... WHERE lease_token = mine   (0 rows → rollback)
                    INSERT processed_orders ON CONFLICT (event_id) DO NOTHING
                    UPDATE processing_attempts SET finished_at, result
          │
   on failure: status=failed + next_attempt_at = now() + backoff, or status=dead past the budget
```

**Ingestion.** The API validates the body with zod, inserts the event with `ON CONFLICT (event_id)
DO NOTHING`, and returns 202 whether the insert happened or not. A duplicate with a different
payload is logged and ignored; the first committed payload wins.

**Claiming.** Workers never talk to each other. Each loop runs one short transaction whose
`UPDATE` selects the next eligible row `FOR UPDATE SKIP LOCKED`: pending or failed events whose `next_attempt_at`
has passed, or processing events whose `lease_expires_at` has passed. Row locking makes it
impossible for two loops to claim the same row. Every claim gets a fresh `lease_token`; every later
write for that claim is guarded by the token, so a worker that lost its lease cannot overwrite
whoever holds it now. The same transaction marks any attempt row left open by a previous holder as
`crashed` and inserts the new attempt row. If nothing is eligible the loop sleeps `POLL_INTERVAL_MS`.

**Leases and crashes.** A claim is valid for `LEASE_MS`. While the business action runs, a
heartbeat extends the lease every `LEASE_MS / 3` (never more often than once a second). A worker
that dies stops heartbeating, the lease expires, and the row becomes eligible again. The claim
query is the recovery mechanism; there is no separate reaper. A worker that is still running when
its lease is reclaimed finds out one of two ways: its next heartbeat updates zero rows, or its
completion update updates zero rows and rolls back. Either way it logs and discards its result.
Its attempt row was already closed as `crashed` by the reclaimer. A heartbeat that cannot reach the
database at all is treated as still holding the lease, which is the gap described in limitation 1.

**Completion.** Marking the event succeeded and inserting the `processed_orders` row happen in one
transaction, guarded by the lease token. There is no window where the business row exists but the
event is not marked done. The `UNIQUE (event_id)` on `processed_orders` plus `ON CONFLICT DO
NOTHING` is a second guard for any path that reaches completion twice.

**Retries.** Backoff is `min(BASE × 2^(n-1), MAX)` plus a random jitter in `[0, BASE/2)`, where
`n` is the attempt's position within the current retry budget, computed as
`attempt_count - (retry_budget_attempts - MAX_ATTEMPTS)`. After the budget is used up the event is
`dead`. A manual retry (`POST /events/:id/retry`, or the button on the page) is a single conditional
update that only applies to a dead event: it sets `retry_budget_attempts = attempt_count +
MAX_ATTEMPTS`, so the event gets a fresh budget while attempt numbers keep increasing. A graceful
release (below) adds one to the budget, which shifts `n` down by one; the formula clamps at the base
delay, so the only effect is a slightly earlier next retry.

**Shutdown.** On SIGTERM a worker stops claiming, waits up to 8 s for in-flight events (a fixed
constant, kept under the 10 s `stop_grace_period` in compose), then releases the rest back to
`pending` with the attempt recorded as `released` and the budget increased by one so the release
does not cost a retry. `docker kill` sends SIGKILL and skips this, which is the crash path.

### Data model

| Table | Purpose |
|---|---|
| `webhook_events` | One row per event id: payload, status (`pending`, `processing`, `succeeded`, `failed`, `dead`), attempt counters, lease columns. The queue and the state machine. |
| `processed_orders` | The record of real work: `(order_id, event_id, processed_at)`, `UNIQUE (event_id)`. Written inside the completion transaction, never reconstructed. |
| `processing_attempts` | One row per attempt: event, attempt number, worker id, start, finish, result (`succeeded`, `failed`, `released`, `crashed`), error. `UNIQUE (event_id, attempt_number)`. |

Schema is defined in TypeScript with Drizzle (`packages/shared/src/db/schema.ts`) and the generated
SQL migration is checked in (`packages/shared/drizzle/0000_init.sql`).

### Configuration

All via environment variables, with defaults in `docker-compose.yml` and `.env.example`:
`MAX_ATTEMPTS` (5), `BACKOFF_BASE_MS` (2000), `BACKOFF_MAX_MS` (60000), `LEASE_MS` (30000),
`POLL_INTERVAL_MS` (1000), `WORKER_CONCURRENCY` (5).

### Simulate contract

`data.simulate` is honoured exactly as specified: `ok` (default), `fail_then_succeed:N` (fails while
the attempt number is ≤ N), `always_fail`, `slow:N` (sleeps N seconds). Case and whitespace are
ignored. `N` must be a non-negative integer; malformed or unknown values behave as `ok` and the
warning is stored on the attempt. A `slow:N` longer than the lease is fine because the heartbeat
keeps the lease alive. A `fail_then_succeed:N` with N at or above `MAX_ATTEMPTS` goes dead and can be manually
retried. A missing `data.orderId` is a permanent validation failure: the event goes dead after one
attempt, because `processed_orders.order_id` cannot be null.

## Libraries

| Library | Why |
|---|---|
| Drizzle ORM + postgres.js | Typed schema in TypeScript, generated SQL migrations that can be read in review, and no resistance to raw SQL for the claim query. Prisma hides the SQL and has no first-class `FOR UPDATE SKIP LOCKED`; TypeORM brings a decorator-based entity model this project does not need. |
| zod | One schema for the webhook body, validated at the API edge, with its inferred type shared by the workers; also validates environment config so a bad `MAX_ATTEMPTS` fails at boot. |
| Vitest + supertest | Fast, TypeScript-native. Integration tests run against a real Postgres because the properties under test are row-locking semantics; mocking them would prove nothing. |
| Everything else | NestJS's built-in logger and plain npm workspaces (`shared`, `api`, `worker`, `web`). Nothing added that the brief's scope does not call for. |

## Correctness guarantees

Each guarantee names the mechanism and the test that exercises it.

| Guarantee | Mechanism | Test |
|---|---|---|
| Duplicate deliveries, including simultaneous ones, produce one stored event | Primary key on `event_id`, `ON CONFLICT DO NOTHING` | `apps/api/test/ingestion.test.ts`: 50 concurrent posts, one row |
| A later delivery with a different payload does not overwrite the first | Insert is a no-op on conflict; nothing updates the payload | same file |
| Two workers never process the same event at once while its lease is valid (see limitation 1 for the expired-lease case) | `FOR UPDATE SKIP LOCKED` in the claim; heartbeat keeps the lease valid while work runs | `apps/worker/test/exclusivity.test.ts`: two workers, 30 events, max in-flight per event is 1, no overlapping attempts |
| Exactly one `processed_orders` row per successful event | Status change and row insert in one transaction, guarded by lease token; `UNIQUE (event_id)` as backstop | exclusivity test (30 events, 30 rows) and the seeded crash-after-write case |
| A dead worker's event is recovered | Lease expiry makes the row claimable again; no external component | exclusivity test (seeded expired lease, old attempt marked `crashed`) and `npm run demo -- crash` with `docker kill` |
| Recovery never writes a second business row | Transactional completion plus `ON CONFLICT DO NOTHING` | exclusivity test: processed row pre-seeded, still one after recovery |
| A worker that lost its lease cannot overwrite the new owner | Every write after claim is `WHERE lease_token = $mine`; 0 rows rolls the transaction back | `apps/worker/test/retries.test.ts`: lease expires mid-run, second worker finishes, first worker's result is discarded |
| Retries back off and stop at the cap | Attempt counter against `retry_budget_attempts`; exponential delay | retries test: gaps grow, exactly N attempts, none after |
| Manual retry gives a fresh budget without resetting numbers | Conditional update on `status = 'dead'` | `apps/api/test/events.test.ts` and `npm run demo -- permanent-failure` (attempts 1 to 10) |

## Known limitations

1. **A worker that is alive but stalled past the lease causes double execution.** If a worker's
   event loop is blocked or it loses its database connection for longer than `LEASE_MS` without a
   heartbeat landing, another worker reclaims the event and runs the business action again. The
   `processed_orders` table still ends with one row (token guard and UNIQUE), but any
   non-idempotent external side effect would run twice. The heartbeat makes this unlikely; it does
   not make it impossible.
2. **Polling latency.** A new event waits up to `POLL_INTERVAL_MS` (1 s) before an idle worker
   sees it. Under load the gap disappears because busy loops claim again immediately, but an
   SLA on time-to-first-attempt for a quiet system is bounded by this interval.
3. **Hot table.** `webhook_events` is read, locked and updated by every worker loop. At high
   throughput it needs partitioning or archiving of terminal rows, and vacuum tuning.
4. **Attempt result `crashed` is inferred, not observed.** It is written by whichever worker
   reclaims the row, at reclaim time. The attempt's true finish time is unknown.
5. **A crash on the final attempt yields one extra attempt.** An event with `attempt_count ==
   retry_budget` whose worker dies is reclaimed once more, so an `always_fail` event can show
   `MAX_ATTEMPTS + 1` attempts if the crash lands exactly there.
6. **A killed container does not restart on its own.** Docker treats `docker kill` as a manual stop
   and ignores the restart policy. The other worker recovers the event, but
   `docker compose start worker-1` is needed to get back to two workers.
7. **Work distribution can look lopsided.** Each worker claims immediately after a successful claim,
   so with `WORKER_CONCURRENCY=5` the first worker to poll may take five of six slow events. Both are
   busy, which is what matters, but set `WORKER_CONCURRENCY=3` for a more even-looking demo.
8. **Differing duplicate payloads are logged, not stored.** There is no audit table of rejected
   deliveries.
9. **Docker images are large.** The api, worker and migrate images measure 983 MB each because
   `npm ci` installs every workspace's dependencies into every image; the web image, built from
   Next.js standalone output, is 299 MB. See "next", item 5.

## Decisions

- **Postgres as the queue, no Redis.** The brief weights correctness over throughput and the load
  is small. One system of record lets the claim, the status change and the business write share
  transactions and constraints. A Redis queue would add a second failure domain and require an outbox or
  idempotency layer to get the same guarantee. The cost is polling and a hot table (limitations 2
  and 3).
- **Lease token per claim, not just a worker id.** Each worker runs several loops under one id. A
  stalled loop and a reclaiming loop in the same process would both match `locked_by = me`. The
  token makes ownership per claim.
- **Crashes consume retry budget.** A reclaimed lease counts as a new attempt. The alternative,
  unlimited reclaims, lets an event that crashes its worker every time loop forever.
- **Missing `orderId` goes dead immediately.** Ingestion still returns 202 because the brief says
  persist then acknowledge; the failure is recorded at processing time with the reason.
- **Backoff resets within a fresh budget.** Without this a manual retry starts at attempt 6 and
  every delay sits at the 60 s cap, making a retry eight times slower than the first run (about four minutes of waiting instead of 30 s).
- **Two named worker services, not `deploy.replicas`.** So `docker kill webhook-worker-1` is
  unambiguous.
- **Tests use their own database.** The suite creates and migrates `webhooks_test` on the same
  Postgres so it never races the live workers for events.
- **No LISTEN/NOTIFY in this version.** It needs a dedicated connection and adds a failure mode for
  a latency win that nothing here depends on.

## Demonstrations

Every scenario in the brief can be run as a script or reproduced by hand on the page. Scripts live
in `scripts/`, run with `npm run demo -- <name>`, print PASS/FAIL per check, and exit non-zero on
any failure.

| Scenario | Script | What the script checks | By hand on the page |
|---|---|---|---|
| Duplicate event | `duplicate` | 20 concurrent deliveries plus one with a different payload: 21 × 202, first payload kept, one `processed_orders` row | Click **send** twice with the same id. Second response says `duplicate`; the table shows one row. |
| Temporary failure | `temporary-failure` | `fail_then_succeed:2`: attempts failed, failed, succeeded; every gap is at least 1 s and the second is at least 80 % of the first (jitter tolerance); one row | Simulate `fail_then_succeed:2`, send. Row goes failed, failed, succeeded in about 10 s. Click it: three attempts. |
| Permanent failure | `permanent-failure` | `always_fail`: dead after 5 attempts, no row, no further attempts; then manual retry runs attempts 6 to 10 and goes dead again | Simulate `always_fail`, send. Dead at 5 / 5 after about 35 s with a **retry** button. Click retry: attempts 6 to 10, dead again at 10 / 10. |
| Parallel processing | `parallel` | 6 × `slow:10` finish in about 11 s with both workers holding events at once | Send three `slow:40` events with new ids. All three show `processing (worker-n)` at the same time. |
| Worker crash | `crash` | posts `slow:40`, runs `docker kill` on the worker holding it, the other worker recovers it; history is `crashed` then `succeeded`, one row; restarts the killed worker | Send `slow:40`, read the worker in the status column, run `docker kill webhook-worker-1` (or `-2`). Within about 30 s (the lease, counted from the last heartbeat) the row moves to the other worker and finishes. Click it: attempt 1 crashed, attempt 2 succeeded. Then `docker compose start worker-1`. |
| Burst | `burst` | posts 500 events in batches of 50; asserts every response is 202, every event reaches a terminal state, 500 `processed_orders` rows, and `/health` answers in under 1 s throughout. Prints the measured ingest and drain times (on a laptop: about 0.5 s and 15 s). | Script only. Watch the page count climb while it runs. |

After any scenario, the business table can be counted directly:

```
docker compose exec db psql -U postgres -d webhooks -c "select event_id, count(*) from processed_orders group by event_id having count(*) > 1"
```

That query returns no rows.

## Tests

`npm test` runs 23 tests in about 15 seconds:

| File | Count | Covers |
|---|---|---|
| `packages/shared/src/simulate.test.ts` | 6 | every documented simulate value, case and whitespace, zero and large N, malformed and non-string input |
| `packages/shared/src/backoff.test.ts` | 4 | doubling, cap, attempt 0, bounded jitter |
| `apps/api/test/ingestion.test.ts` | 4 | 202 and pending row; first payload kept on a differing duplicate; 50 concurrent identical posts give one row; 400 on invalid body |
| `apps/api/test/events.test.ts` | 3 | list with filter and detail with attempts; retry resets status and budget but not attempt count; 409 and 404 on retry |
| `apps/worker/test/exclusivity.test.ts` | 2 | two real workers over 30 events: max one worker inside any event, no overlapping attempts, 30 rows; recovery of a seeded crash that already wrote its row keeps one row |
| `apps/worker/test/retries.test.ts` | 4 | backoff gaps on temporary failure; dead at the budget with no further attempts; validation failure not retried; lease expiry mid-run, second worker finishes, first worker's late result discarded |

The API tests boot the real Nest application and call it over HTTP with supertest. The worker tests
construct real `WorkerService` instances against Postgres, two of them in one process where the
scenario needs two workers. No library is mocked. The test doubles are `Processor` subclasses
injected into the worker (one counts in-flight work per event, one sleeps on its first attempt) and
a `heartbeatEnabled` flag on the worker, switched off in the lease-expiry test so the lease really
does expire.

## What I'd do next

1. **An outbox for external side effects.** Today the only business action is a local insert, which
   the token guard and UNIQUE make safe. A real downstream call (email, payment) would need an
   idempotency key recorded in the completion transaction and sent by a separate step, so
   limitation 1 cannot double-send.
2. **LISTEN/NOTIFY as a wake-up.** Removes the poll latency without removing polling as the
   fallback.
3. **Structured logging with a request/event id.** The built-in logger is fine for reading one
   container's output; correlating an event across API and two workers wants JSON lines.
4. **Archive terminal events.** Move `succeeded` and `dead` rows older than N days to a history
   table so the claim query's working set stays small.
5. **Slimmer images.** Per-workspace install with `npm ci --workspace` once the lockfile layout
   supports it cleanly, or a bundler.

The order is: first the thing that can cause real-world damage, then throughput, then operability,
then cost.

## Repository layout

```
apps/api         NestJS: POST /webhooks, GET /events, POST /events/:id/retry
apps/worker      NestJS application context: claim loop, processor, repository
apps/web         Next.js operations page
packages/shared  zod schemas, simulate parser, backoff, config, Drizzle schema and migrations
scripts          demo scenarios
test             shared test database setup
plan.md          the design written before implementation
```

What changed between `plan.md` and the build: the ingestion response dropped the redundant
`accepted: true` field; the planned `failed / lease lost` attempt outcome does not exist because the
reclaiming worker has already closed that attempt as `crashed` by the time the late worker notices;
migrations live in `packages/shared` rather than the API; demo scripts are TypeScript, not shell,
so they run the same on every platform; tests got their own database after they were seen racing
the live workers; backoff resets within a fresh budget after a manual retry; and the uneven work
split with `WORKER_CONCURRENCY=5` was found during the parallel demo and recorded as limitation 7.
