import { sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Processor, ProcessResult } from '../src/processor';
import { Claim, QueueRepository } from '../src/queue.repository';
import { WorkerService } from '../src/worker.service';
import { connect, count, seedEvents, testConfig, truncate, waitUntilSettled } from './helpers';

const { db, client } = connect();
const config = testConfig();

class CountingProcessor extends Processor {
  inFlight = new Map<string, number>();
  maxInFlight = 0;

  override async process(claim: Claim): Promise<ProcessResult> {
    const n = (this.inFlight.get(claim.eventId) ?? 0) + 1;
    this.inFlight.set(claim.eventId, n);
    this.maxInFlight = Math.max(this.maxInFlight, n);
    await sleep(50);
    this.inFlight.set(claim.eventId, n - 1);
    return { orderId: claim.payload.data.orderId! };
  }
}

function startWorker(id: string, processor: Processor) {
  process.env.WORKER_ID = id;
  const service = new WorkerService(config, new QueueRepository(db, config), processor);
  service.onApplicationBootstrap();
  return service;
}

describe('two workers sharing one queue', () => {
  beforeEach(() => truncate(db));
  afterAll(() => client.end());

  it('never run the same event at the same time and write one processed row each', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `evt_${i}`);
    await seedEvents(db, ids);

    const processor = new CountingProcessor();
    const workers = [startWorker('worker-a', processor), startWorker('worker-b', processor)];
    await waitUntilSettled(db);
    await Promise.all(workers.map((w) => w.onApplicationShutdown()));

    expect(processor.maxInFlight).toBe(1);
    expect(await count(db, sql`webhook_events where status = 'succeeded'`)).toBe(30);
    expect(await count(db, sql`processed_orders`)).toBe(30);
    expect(await count(db, sql`processing_attempts`)).toBe(30);

    const overlaps = await count(db, sql`
      processing_attempts a join processing_attempts b
        on a.event_id = b.event_id and a.id < b.id
       and a.started_at < b.finished_at and b.started_at < a.finished_at
    `);
    expect(overlaps).toBe(0);

    const byWorker = await db.execute(sql`
      select worker_id, count(*)::int as n from processing_attempts group by worker_id
    `);
    expect(byWorker).toHaveLength(2);
  });

  it('produce one processed row for an event even when it is claimable again after a crash', async () => {
    await seedEvents(db, ['evt_dup']);
    await db.execute(sql`
      update webhook_events
      set status = 'processing', attempt_count = 1, locked_by = 'worker-dead',
          lease_token = gen_random_uuid(), lease_expires_at = now() - interval '1 minute'
      where event_id = 'evt_dup'
    `);
    await db.execute(sql`insert into processing_attempts (event_id, attempt_number, worker_id) values ('evt_dup', 1, 'worker-dead')`);
    await db.execute(sql`insert into processed_orders (order_id, event_id) values ('ORD-evt_dup', 'evt_dup')`);

    const worker = startWorker('worker-a', new Processor());
    await waitUntilSettled(db);
    await worker.onApplicationShutdown();

    expect(await count(db, sql`processed_orders where event_id = 'evt_dup'`)).toBe(1);
    const [event] = await db.execute(sql`select status, attempt_count from webhook_events where event_id = 'evt_dup'`);
    expect(event).toMatchObject({ status: 'succeeded', attempt_count: 2 });
    const [crashed] = await db.execute(sql`select result from processing_attempts where event_id = 'evt_dup' and attempt_number = 1`);
    expect(crashed).toMatchObject({ result: 'crashed' });
  });
});
