# Reliable Webhook Processor — Design and Implementation Plan

This document captures the design before implementation: architecture, data model, the
correctness argument, the trade-offs behind each choice, and the order in which the system is built.
The design content is unchanged since it was written; only this note and the limitation numbering
were touched afterwards. The README describes the system as built and lists what changed.

---

## 0. Goals and evaluation priorities

The system must stay correct when webhooks arrive more than once, when processing fails, and when
a worker dies at any point. The design goals, in order: no duplicate business writes under
concurrency, bounded retries with backoff, recovery from worker crashes without manual
intervention, a data model that makes the current state inspectable, and tests that exercise those
failure modes rather than happy paths.

Fixed stack: TypeScript everywhere, NestJS backend, Next.js frontend, PostgreSQL.

---

## 1. Key architectural decision: PostgreSQL-backed queue (no Redis)

**Decision:** Use PostgreSQL itself as the job queue. Workers claim events with
`SELECT ... FOR UPDATE SKIP LOCKED` inside a transaction, and hold a time-bounded lease.

**Why, versus Redis + BullMQ:**

| Concern | Postgres queue | Redis/BullMQ |
|---|---|---|
| Atomicity between "claim event" and "write processed_orders" | Same DB, one transaction. Exactly-once business write is enforceable. | Two systems. Need outbox/idempotency keys to bridge; more failure modes. |
| Duplicate protection | `UNIQUE(event_id)` on `processed_orders` is the final guard, in the same transaction as the state transition. | Still need the DB uniqueness; queue dedup (jobId) is a second, weaker layer. |
| Crash recovery | Lease expiry = a timestamp column; any worker can reclaim. Fully inspectable with SQL. | BullMQ stalled-job detection works but is opaque and config-heavy. |
| Operational footprint | One extra container: none. | One more container, one more thing to explain and fail. |
| Throughput | Fine for 500-event burst. Not for 50k/s. | Better at very high throughput. |

The expected load is small and correctness matters more than throughput, so one system of record
wins. Workers poll for work; polling adds up to one poll interval of latency and makes
`webhook_events` a hot table under heavy load. `LISTEN/NOTIFY` could remove the latency later but
needs a dedicated connection and is left out of the first version.

---

## 2. Libraries (and why)

| Area | Choice | Why |
|---|---|---|
| Monorepo | npm workspaces (`apps/api`, `apps/worker`, `apps/web`, `packages/shared`) | Zero extra tooling. Nx/Turbo add nothing for 3 apps. |
| Backend | NestJS (current stable) | Fixed by brief. |
| DB access | **Drizzle ORM** + `postgres` (postgres.js) driver | Type-safe schema in TS, SQL-first (we need raw `FOR UPDATE SKIP LOCKED`, `ON CONFLICT`, advisory control), migrations generated as plain SQL we can read and review. Prisma hides the SQL and fights explicit locking. TypeORM is heavier and its typing is weaker. |
| Migrations | drizzle-kit generated SQL, applied by a one-shot `migrate` compose service | Reviewable SQL; one command startup; one place where schema changes happen. |
| Validation | `zod` (shared package) + a Nest `ZodValidationPipe` | One schema shared by API, worker and frontend. Avoids class-validator decorator duplication. |
| Logging | NestJS built-in `Logger` | Sufficient for this scope; worker id goes in the logger context. A structured logger is a later concern. |
| Config | `zod`-validated env | Fail fast on bad config (e.g. non-numeric `MAX_ATTEMPTS`). |
| Tests | **Vitest** | Fast, TS-native, same tool for unit + integration. Integration tests run against the compose Postgres via `DATABASE_URL`, truncating tables between tests, because the properties under test are DB-level locking semantics; mocking them would prove nothing. |
| Frontend | Next.js (current stable, App Router), server components fetching the API, plain CSS | Minimal UI; the page is an operations view, not a product. |
| Worker | Plain Node process using Nest's standalone application context (`NestFactory.createApplicationContext`) | Reuses DI, config, DB module. No HTTP server in workers. |

---

## 3. Data model

### `webhook_events`
| column | type | notes |
|---|---|---|
| `event_id` | text PK | from payload. Natural key, uniqueness is the dedup guard at ingestion. |
| `type` | text | |
| `payload` | jsonb | the full original body (first one wins) |
| `status` | enum `pending \| processing \| succeeded \| failed \| dead` | `failed` = retryable failure waiting for backoff; `dead` = permanently failed. |
| `attempt_count` | int default 0 | total attempts ever made (never resets) |
| `retry_budget_attempts` | int, default `MAX_ATTEMPTS` | attempts allowed in the *current* budget window; on manual retry set to `attempt_count + MAX_ATTEMPTS` (stretch 8: fresh budget, attempt numbers keep increasing) |
| `next_attempt_at` | timestamptz not null default now() | when the event becomes eligible; used for backoff |
| `locked_by` | text null | worker id holding the lease, for display and logs |
| `lease_token` | uuid null | new value per claim; heartbeat and completion must match it. Workers run several slots under one worker id, so the id alone cannot identify a claim. |
| `lease_expires_at` | timestamptz null | crash recovery: reclaimable when past |
| `last_error` | text null | |
| `received_at`, `updated_at` | timestamptz | |

Index: `(status, next_attempt_at)` for the claim query; `(lease_expires_at)` for reclaim.

### `processed_orders` (required by brief, exact shape)
| column | type |
|---|---|
| `order_id` | text |
| `event_id` | text **UNIQUE**, FK → webhook_events |
| `processed_at` | timestamptz |

Surrogate `id` PK is fine; the **UNIQUE on `event_id`** is the single hard guarantee that
processing can never produce two rows for one event.

### `processing_attempts` (stretch 7)
| column | type |
|---|---|
| `id` | bigserial PK |
| `event_id` | text FK |
| `attempt_number` | int, UNIQUE with `event_id` |
| `worker_id` | text |
| `started_at`, `finished_at` | timestamptz |
| `result` | enum `succeeded \| failed \| released \| crashed`, null while in flight |
| `error` | text null |

An attempt row is inserted when the lease is claimed and updated when it finishes. On graceful
shutdown the worker finishes its own rows as `released`. If a worker is killed, the row stays with
`finished_at NULL`; the reclaiming worker marks it `crashed` when it takes over. A worker that
loses its lease while running records `failed` with error `lease lost`.

---

## 4. Processing lifecycle (the core correctness argument)

```
POST /webhooks
  └─ INSERT ... ON CONFLICT (event_id) DO NOTHING   → 202 either way
     "first" = the first transaction Postgres commits. If the insert was a no-op, the
     stored payload is read and compared; a differing payload is logged and ignored.

Worker loop (each worker runs WORKER_CONCURRENCY of these, default 5):
  Claim immediately again after a successful claim; sleep POLL_INTERVAL_MS only when nothing was found.
  1. CLAIM  (one short transaction)
       UPDATE webhook_events SET status='processing', locked_by=$me, lease_token=gen_random_uuid(),
              lease_expires_at = now()+LEASE, attempt_count = attempt_count+1
       WHERE event_id = (
         SELECT event_id FROM webhook_events
         WHERE (status IN ('pending','failed') AND next_attempt_at <= now())
            OR (status='processing' AND lease_expires_at < now())      -- crashed lease
         ORDER BY next_attempt_at
         FOR UPDATE SKIP LOCKED LIMIT 1)
       RETURNING *;
       INSERT INTO processing_attempts (...started...)
       -- if previous attempt row has finished_at NULL, mark it 'crashed'
  2. EXECUTE  the simulate behaviour (outside any transaction; may be slow)
       - heartbeat: UPDATE lease_expires_at = now()+LEASE WHERE event_id=$id AND lease_token=$token
         every LEASE/3. If it updates 0 rows the lease is gone: set a flag, skip COMPLETE,
         record the attempt as failed with error 'lease lost'.
  3. COMPLETE (one transaction)
       UPDATE webhook_events SET status='succeeded', locked_by=NULL, lease_token=NULL ...
         WHERE event_id=$id AND lease_token=$token;
       -- 0 rows → ROLLBACK; someone else owns the event now
       INSERT INTO processed_orders (order_id, event_id, processed_at)
         ON CONFLICT (event_id) DO NOTHING;
       UPDATE processing_attempts SET finished_at, result='succeeded'
     or on failure (same guard):
       if attempt_count >= retry_budget_attempts → status='dead'
       else status='failed', next_attempt_at = now() + backoff(attempt_count)

Shutdown:
  SIGTERM → stop claiming, wait for in-flight events up to a grace period, release any still
  running (status='pending', locked_by=NULL) so they are picked up at once rather than after
  lease expiry. SIGKILL (docker kill) skips all of this; that is the crash path above.
```

Why this is correct:

- **Duplicate ingestion**, including simultaneous: PK on `event_id` + `ON CONFLICT DO NOTHING` is
  atomic in Postgres. Concurrent inserts serialise on the index; exactly one wins.
- **Two workers never process the same event**: the claim is a single `UPDATE ... FOR UPDATE SKIP
  LOCKED`. Row-level lock means two workers cannot both transition the same row. Caveat (documented):
  after lease expiry a second worker *can* claim while the first is still running; see §6.
- **Exactly one `processed_orders` row**: the insert and the status change are one transaction, so
  a crash between them is impossible; either both land or neither does. The UNIQUE constraint with
  `ON CONFLICT DO NOTHING` is the second line of defence: if the row somehow exists already (seeded,
  restored, or a future code path), the reclaiming worker's insert is a no-op and the event is still
  marked succeeded. One row, always.
- **Crash recovery**: a dead worker never extends its lease, so `lease_expires_at` passes and the
  row is eligible again. No external reaper needed; the claim query itself is the reaper.
- **Lease-token guard** (`WHERE lease_token=$token`): a zombie slot that comes back after its lease
  was reclaimed cannot overwrite the new owner's state, even if the new owner is another slot in the
  same worker process.

### Backoff
`delay = min(BASE * 2^(attempt-1), MAX_DELAY) + jitter`. Defaults: base 2s, cap 60s, attempts 5.
All via env: `MAX_ATTEMPTS`, `BACKOFF_BASE_MS`, `BACKOFF_MAX_MS`, `LEASE_MS`, `POLL_INTERVAL_MS`,
`WORKER_CONCURRENCY`. `MAX_ATTEMPTS` is also read by the API for the
default retry budget and for manual retry.

### Simulate contract
| value | implementation |
|---|---|
| `ok` / absent / unknown | succeed |
| `fail_then_succeed:N` | throw if `attempt_count <= N`. If N ≥ MAX_ATTEMPTS the event becomes `dead`; a manual retry gives a fresh budget, attempt numbers continue, so it then succeeds. |
| `always_fail` | throw |
| `slow:N` | `await sleep(N*1000)`, then succeed. Heartbeat extends the lease, so N > LEASE does **not** cause reclaim while the worker is alive. If the worker is killed, lease expires and another picks it up. |

Parser rules: `N` must be a non-negative integer, otherwise the value is malformed. Case and
surrounding whitespace are ignored. Malformed or unknown values behave as `ok` and the attempt
records a warning in `error`, so an awkward input can never wedge an event.

---

## 5. API surface

| Method | Path | Purpose |
|---|---|---|
| POST | `/webhooks` | ingest → 202 `{ eventId, accepted: true, duplicate: bool }` |
| GET | `/events?status=&limit=&offset=` | list for ops page |
| GET | `/events/:eventId` | detail + attempts |
| POST | `/events/:eventId/retry` | manual retry (stretch 8): one conditional `UPDATE ... WHERE status='dead'` that sets `pending`, clears lease fields, `retry_budget_attempts = attempt_count + MAX_ATTEMPTS`. 0 rows → 409. |
| GET | `/health` | liveness |

---

## 6. Known limitations

1. If a worker is alive but stalled (e.g. event loop blocked, network partition to DB) longer than
   `LEASE_MS` without heartbeating, another worker reclaims the event and the business action may
   be *executed* twice. `processed_orders` still gets one row (UNIQUE), but any non-idempotent
   external side-effect would not be protected. Mitigation is the heartbeat; it is not a guarantee.
2. Polling-based claiming adds up to `POLL_INTERVAL_MS` latency before a new event is picked up.
3. `webhook_events` is a hot table; at high throughput Postgres-as-queue needs partitioning/vacuum tuning.
4. Attempt history "crashed" is inferred by the next claimer, not observed.
5. A worker killed on the final attempt is reclaimed once more, so an `always_fail` event can show
   `MAX_ATTEMPTS + 1` attempts if a crash lands exactly there.
6. Payload-differs-on-duplicate is logged, not stored. Could add a `rejected_duplicates` table.
7. No auth, no rate-limiting (out of scope by brief).

---

## 7. Tests (Vitest, against real Postgres)

Required: ≥2 meaningful, ≥1 on concurrency/dup/retry/crash.

1. **Concurrent duplicate ingestion**: fire 50 parallel POSTs with the same `eventId`, run workers,
   assert `processed_orders` has exactly 1 row and the stored payload is the first one.
2. **Two workers, one event**: run two claim loops against the same DB, assert no event is ever
   claimed by both at once (track `locked_by` transitions).
3. **Retry then success**: `fail_then_succeed:2`, assert 3 attempts recorded, final `succeeded`,
   `next_attempt_at` grew with backoff.
4. **Permanent failure**: `always_fail`, assert exactly `MAX_ATTEMPTS` attempts, status `dead`,
   no further claims.
5. **Crash after business write**: seed the stale state directly: a `processed_orders` row exists,
   the event is `processing` with `lease_expires_at` in the past. Run a worker; assert still one row
   and status `succeeded`.
6. **Manual retry budget**: dead event → retry → attempt numbers continue from where they stopped.
7. Unit: simulate parser, backoff calculator.

---

## 8. Demo scripts (`scripts/`)

Shell + TS scripts documented in README:
- `demo-duplicate.sh` — same eventId, 10 parallel curls → `SELECT count(*) FROM processed_orders WHERE event_id=...`
- `demo-temporary-failure.sh`
- `demo-permanent-failure.sh`
- `demo-parallel.sh` — 6 × `slow:10`, watch two workers' logs
- `demo-crash.sh` — submit `slow:30`, `docker kill` the worker holding it, show recovery
- `demo-burst.ts` — 500 events, poll until all terminal, print timing

---

## 9. Repository layout

```
.
├── docker-compose.yml          # db, migrate, api, worker-1, worker-2, web
├── package.json                # npm workspaces
├── tsconfig.base.json
├── packages/shared/            # zod schemas, simulate parser, backoff, types
├── apps/api/                   # NestJS: webhooks, events controllers; db module; migrations
├── apps/worker/                # Nest app-context; claim loop; processor
├── apps/web/                   # Next.js ops page
├── scripts/                    # demo scripts
├── plan.md
└── README.md
```

Docker Compose: `worker-1` and `worker-2` as two explicit services (same image, different
`WORKER_ID`, fixed `container_name`) so `docker kill` is unambiguous for the crash demo.
`stop_grace_period` matches the worker's shutdown grace. A one-shot `migrate` service runs
migrations; `api` and workers depend on it completing and on the database health check. The web
app gets `API_URL` for server-side fetches (compose hostname) and `NEXT_PUBLIC_API_URL` for the
browser.

---

## 10. Implementation order

The system is built bottom-up so each layer is verified before the next depends on it:
storage and locking first, then ingestion, then the worker, then everything that reads from them.

| # | Step | Deliverable |
|---|---|---|
| 1 | **Scaffold monorepo** | npm workspaces, tsconfig base, `packages/shared` skeleton, `apps/api` Nest skeleton with `/health`, `apps/worker` skeleton, `apps/web` Next skeleton |
| 2 | **Database layer** | Drizzle schema for 3 tables, migration SQL, DB module, env config with zod, `docker-compose.yml` with postgres + migrate |
| 3 | **Ingestion** | `POST /webhooks` with zod validation, `ON CONFLICT DO NOTHING`, 202 semantics |
| 4 | **Worker claim loop** | lease-based claim with `FOR UPDATE SKIP LOCKED`, per-worker concurrency, heartbeat, graceful shutdown, attempt rows |
| 5 | **Processor + simulate + retries** | simulate contract, backoff, dead-letter, `processed_orders` insert |
| 6 | **Tests** | Vitest integration tests from §7, before any UI work so the core is proven first |
| 7 | **Compose full stack** | api, worker-1, worker-2, web services; one-command startup verified from clean clone |
| 8 | **Read API + manual retry** | `/events`, `/events/:id`, `/events/:id/retry` |
| 9 | **Ops page** | Next.js page listing events, attempts, errors; retry button |
| 10 | **Demo scripts** | §8 scripts, verified |
| 11 | **README** | architecture, libraries, guarantees, limitations, decisions, next steps |

---

## 11. Decisions where the brief was open

- **Missing `orderId`**: ingestion still returns 202 (persist, then acknowledge). At processing time
  it is a permanent validation failure: the event goes `dead` with the error recorded, because
  `processed_orders.order_id` must not be null.
- **Crashes consume retry budget**: a reclaimed lease counts as a new attempt. An event whose worker
  is killed repeatedly eventually goes `dead` instead of looping forever, and the attempt history
  shows why.
- **Defaults**: `MAX_ATTEMPTS = 5`, `LEASE_MS = 30000`, `POLL_INTERVAL_MS = 1000`, `WORKER_CONCURRENCY = 5`.
- **Two named worker services** in compose rather than `deploy.replicas`, so `docker kill` has an
  unambiguous target.
- **No LISTEN/NOTIFY** in the first version; polling is simpler and sufficient at this load.
