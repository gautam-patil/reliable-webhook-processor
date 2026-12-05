import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDb, Db, loadConfig } from '@webhook/shared';

Logger.overrideLogger(false);

export const TEST_DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/webhooks';

export function testConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    POLL_INTERVAL_MS: '100',
    BACKOFF_BASE_MS: '200',
    BACKOFF_MAX_MS: '500',
    LEASE_MS: '3000',
    ...overrides,
  });
}

export function connect() {
  return createDb(TEST_DATABASE_URL, 10);
}

export async function truncate(db: Db) {
  await db.execute(sql`truncate processing_attempts, processed_orders, webhook_events`);
}

export async function seedEvents(db: Db, ids: string[], data: Record<string, unknown> = {}, budget = 5) {
  for (const id of ids) {
    const payload = { eventId: id, type: 'order.created', data: { orderId: `ORD-${id}`, ...data } };
    await db.execute(sql`
      insert into webhook_events (event_id, type, payload, retry_budget_attempts)
      values (${id}, 'order.created', ${JSON.stringify(payload)}::jsonb, ${budget})
    `);
  }
}

export async function waitUntilSettled(db: Db, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await db.execute(sql`
      select count(*)::int as n from webhook_events where status not in ('succeeded', 'dead')
    `);
    if ((rows[0] as { n: number }).n === 0) return;
    await sleep(100);
  }
  throw new Error('events did not settle in time');
}

export async function count(db: Db, query: ReturnType<typeof sql>): Promise<number> {
  const rows = await db.execute(sql`select count(*)::int as n from ${query}`);
  return (rows[0] as { n: number }).n;
}
