import { sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Config } from '@webhook/shared';
import { Processor, ProcessResult } from '../src/processor';
import { Claim, QueueRepository } from '../src/queue.repository';
import { WorkerService } from '../src/worker.service';
import { connect, count, seedEvents, testConfig, truncate, waitUntilSettled } from './helpers';

const { db, client } = connect();

function startWorker(id: string, config: Config, processor = new Processor(), heartbeat = true) {
  process.env.WORKER_ID = id;
  const service = new WorkerService(config, new QueueRepository(db, config), processor);
  service.heartbeatEnabled = heartbeat;
  service.onApplicationBootstrap();
  return service;
}

async function attempts(eventId: string) {
  return db.execute(sql`
    select attempt_number, worker_id, result, error,
           extract(epoch from (started_at - lag(finished_at) over (order by attempt_number))) as gap
    from processing_attempts where event_id = ${eventId} order by attempt_number
  `) as Promise<{ attempt_number: number; worker_id: string; result: string; error: string | null; gap: string | null }[]>;
}

describe('retries', () => {
  beforeEach(() => truncate(db));
  afterAll(() => client.end());

  it('retries a temporary failure with backoff and then succeeds', async () => {
    const config = testConfig({ BACKOFF_BASE_MS: '300', BACKOFF_MAX_MS: '2000' });
    await seedEvents(db, ['evt_tmp'], { simulate: 'fail_then_succeed:2' });

    const worker = startWorker('worker-a', config);
    await waitUntilSettled(db);
    await worker.onApplicationShutdown();

    const [event] = await db.execute(sql`select status, attempt_count from webhook_events`);
    expect(event).toMatchObject({ status: 'succeeded', attempt_count: 3 });
    expect(await count(db, sql`processed_orders where event_id = 'evt_tmp'`)).toBe(1);

    const rows = await attempts('evt_tmp');
    expect(rows.map((r) => r.result)).toEqual(['failed', 'failed', 'succeeded']);
    expect(Number(rows[1].gap)).toBeGreaterThanOrEqual(0.3);
    expect(Number(rows[2].gap)).toBeGreaterThanOrEqual(0.6);
  });

  it('stops after the retry budget and marks the event dead', async () => {
    const config = testConfig();
    await seedEvents(db, ['evt_dead'], { simulate: 'always_fail' }, 3);

    const worker = startWorker('worker-a', config);
    await waitUntilSettled(db);
    await sleep(1000);
    await worker.onApplicationShutdown();

    const [event] = await db.execute(sql`select status, attempt_count, last_error from webhook_events`);
    expect(event).toMatchObject({ status: 'dead', attempt_count: 3, last_error: 'simulated failure' });
    expect(await count(db, sql`processing_attempts`)).toBe(3);
    expect(await count(db, sql`processed_orders`)).toBe(0);
  });

  it('does not retry a validation failure', async () => {
    const config = testConfig();
    await db.execute(sql`
      insert into webhook_events (event_id, type, payload, retry_budget_attempts)
      values ('evt_bad', 'order.created', '{"eventId":"evt_bad","type":"order.created","data":{}}', 5)
    `);

    const worker = startWorker('worker-a', config);
    await waitUntilSettled(db);
    await worker.onApplicationShutdown();

    const [event] = await db.execute(sql`select status, attempt_count, last_error from webhook_events`);
    expect(event).toMatchObject({ status: 'dead', attempt_count: 1, last_error: 'data.orderId is required' });
  });

  it('discards the result of a worker whose lease expired while another finished the event', async () => {
    const config = testConfig({ LEASE_MS: '1000', WORKER_CONCURRENCY: '1' });
    await seedEvents(db, ['evt_slow']);

    class SlowOnce extends Processor {
      override async process(claim: Claim): Promise<ProcessResult> {
        if (claim.attemptNumber === 1) await sleep(3000);
        return { orderId: claim.payload.data.orderId! };
      }
    }

    const stalled = startWorker('worker-stalled', config, new SlowOnce(), false);
    await sleep(1500);
    const fresh = startWorker('worker-fresh', config, new SlowOnce());
    await waitUntilSettled(db);
    await sleep(2500);
    await Promise.all([stalled.onApplicationShutdown(), fresh.onApplicationShutdown()]);

    const rows = await attempts('evt_slow');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ worker_id: 'worker-stalled', result: 'crashed' });
    expect(rows[1]).toMatchObject({ worker_id: 'worker-fresh', result: 'succeeded' });

    const [event] = await db.execute(sql`select status, attempt_count from webhook_events`);
    expect(event).toMatchObject({ status: 'succeeded', attempt_count: 2 });
    expect(await count(db, sql`processed_orders`)).toBe(1);
  });
});
