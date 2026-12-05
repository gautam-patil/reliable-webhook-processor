import { sql } from 'drizzle-orm';
import {
  bigserial,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const eventStatus = pgEnum('event_status', [
  'pending',
  'processing',
  'succeeded',
  'failed',
  'dead',
]);

export const attemptResult = pgEnum('attempt_result', [
  'succeeded',
  'failed',
  'released',
  'crashed',
]);

export const webhookEvents = pgTable(
  'webhook_events',
  {
    eventId: text('event_id').primaryKey(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    status: eventStatus('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    retryBudgetAttempts: integer('retry_budget_attempts').notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lockedBy: text('locked_by'),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    lastError: text('last_error'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('webhook_events_claim_idx').on(t.status, t.nextAttemptAt),
    index('webhook_events_lease_idx')
      .on(t.leaseExpiresAt)
      .where(sql`${t.status} = 'processing'`),
  ],
);

export const processedOrders = pgTable(
  'processed_orders',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: text('order_id').notNull(),
    eventId: text('event_id')
      .notNull()
      .references(() => webhookEvents.eventId),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('processed_orders_event_id_key').on(t.eventId)],
);

export const processingAttempts = pgTable(
  'processing_attempts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    eventId: text('event_id')
      .notNull()
      .references(() => webhookEvents.eventId),
    attemptNumber: integer('attempt_number').notNull(),
    workerId: text('worker_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    result: attemptResult('result'),
    error: text('error'),
  },
  (t) => [
    uniqueIndex('processing_attempts_event_attempt_key').on(t.eventId, t.attemptNumber),
    index('processing_attempts_event_idx').on(t.eventId),
  ],
);

export type WebhookEvent = typeof webhookEvents.$inferSelect;
export type ProcessedOrder = typeof processedOrders.$inferSelect;
export type ProcessingAttempt = typeof processingAttempts.$inferSelect;
export type EventStatus = (typeof eventStatus.enumValues)[number];
export type AttemptResult = (typeof attemptResult.enumValues)[number];
