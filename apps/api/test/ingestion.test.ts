import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '@webhook/shared';
import { AppModule } from '../src/app.module';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/webhooks';
process.env.DATABASE_URL = DATABASE_URL;

const { db, client } = createDb(DATABASE_URL, 2);
let app: INestApplication;

const event = (overrides: Record<string, unknown> = {}) => ({
  eventId: 'evt_1',
  type: 'order.created',
  data: { orderId: 'ORD-1', customerId: 'CUS-1' },
  ...overrides,
});

async function rowCount(eventId: string) {
  const rows = await db.execute(sql`select count(*)::int as n from webhook_events where event_id = ${eventId}`);
  return (rows[0] as { n: number }).n;
}

describe('POST /webhooks', () => {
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

  it('accepts a new event with 202 and stores it pending', async () => {
    const res = await request(app.getHttpServer()).post('/webhooks').send(event());
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ eventId: 'evt_1', duplicate: false });

    const [row] = await db.execute(sql`select status, attempt_count, retry_budget_attempts from webhook_events`);
    expect(row).toMatchObject({ status: 'pending', attempt_count: 0, retry_budget_attempts: 5 });
  });

  it('keeps the first payload when the same eventId arrives again with different data', async () => {
    await request(app.getHttpServer()).post('/webhooks').send(event());
    const res = await request(app.getHttpServer())
      .post('/webhooks')
      .send(event({ data: { orderId: 'ORD-OTHER' } }));

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ eventId: 'evt_1', duplicate: true });
    expect(await rowCount('evt_1')).toBe(1);

    const [row] = await db.execute(sql`select payload->'data'->>'orderId' as order_id from webhook_events`);
    expect(row).toEqual({ order_id: 'ORD-1' });
  });

  it('stores exactly one row when 50 identical deliveries arrive at once', async () => {
    const responses = await Promise.all(
      Array.from({ length: 50 }, () => request(app.getHttpServer()).post('/webhooks').send(event())),
    );

    expect(responses.every((r) => r.status === 202)).toBe(true);
    expect(responses.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    expect(await rowCount('evt_1')).toBe(1);
  });

  it('rejects an invalid body with 400', async () => {
    const res = await request(app.getHttpServer()).post('/webhooks').send({ type: 'order.created' });
    expect(res.status).toBe(400);
    expect(res.body.issues.map((i: { path: string }) => i.path)).toEqual(['eventId', 'data']);
  });
});
