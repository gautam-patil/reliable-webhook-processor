import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '@webhook/shared';
import { AppModule } from '../src/app.module';

process.env.MAX_ATTEMPTS = '5';

const { db, client } = createDb(process.env.DATABASE_URL!, 2);
let app: INestApplication;

async function seed(eventId: string, status: string, attempts: number) {
  await db.execute(sql`
    insert into webhook_events (event_id, type, payload, status, attempt_count, retry_budget_attempts, last_error)
    values (${eventId}, 'order.created', '{"eventId":"x","type":"order.created","data":{"orderId":"ORD-1"}}',
            ${status}::event_status, ${attempts}, 5, 'simulated failure')
  `);
  for (let i = 1; i <= attempts; i++) {
    await db.execute(sql`
      insert into processing_attempts (event_id, attempt_number, worker_id, finished_at, result, error)
      values (${eventId}, ${i}, 'worker-1', now(), 'failed', 'simulated failure')
    `);
  }
}

describe('events', () => {
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
  });
  beforeEach(() => db.execute(sql`truncate processing_attempts, processed_orders, webhook_events`));
  afterAll(async () => {
    await app.close();
    await client.end();
  });

  it('lists events with a status filter and returns one event with its attempts', async () => {
    await seed('evt_dead', 'dead', 5);
    await seed('evt_ok', 'succeeded', 1);

    const list = await request(app.getHttpServer()).get('/events?status=dead');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items.map((e: { eventId: string }) => e.eventId)).toEqual(['evt_dead']);

    const one = await request(app.getHttpServer()).get('/events/evt_dead');
    expect(one.status).toBe(200);
    expect(one.body.attempts).toHaveLength(5);
    expect(one.body.attempts.map((a: { attemptNumber: number }) => a.attemptNumber)).toEqual([1, 2, 3, 4, 5]);

    expect((await request(app.getHttpServer()).get('/events/missing')).status).toBe(404);
  });

  it('retries a dead event with a fresh budget and keeps the attempt count', async () => {
    await seed('evt_dead', 'dead', 5);

    const res = await request(app.getHttpServer()).post('/events/evt_dead/retry');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'pending',
      attemptCount: 5,
      retryBudgetAttempts: 10,
      lockedBy: null,
      leaseToken: null,
    });
  });

  it('refuses to retry an event that is not dead', async () => {
    await seed('evt_ok', 'succeeded', 1);

    expect((await request(app.getHttpServer()).post('/events/evt_ok/retry')).status).toBe(409);
    expect((await request(app.getHttpServer()).post('/events/missing/retry')).status).toBe(404);
  });
});
