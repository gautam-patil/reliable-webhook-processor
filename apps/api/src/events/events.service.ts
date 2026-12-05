import { Inject, Injectable } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { Config, Db, EventStatus, processingAttempts, webhookEvents } from '@webhook/shared';
import { CONFIG, DB } from '../db.module';

export interface ListOptions {
  status?: EventStatus;
  limit: number;
  offset: number;
}

@Injectable()
export class EventsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async list({ status, limit, offset }: ListOptions) {
    const where = status ? eq(webhookEvents.status, status) : undefined;
    const [items, [{ total }]] = await Promise.all([
      this.db
        .select()
        .from(webhookEvents)
        .where(where)
        .orderBy(desc(webhookEvents.receivedAt), desc(webhookEvents.eventId))
        .limit(limit)
        .offset(offset),
      this.db.select({ total: sql<number>`count(*)::int` }).from(webhookEvents).where(where),
    ]);
    return { items, total, limit, offset };
  }

  async get(eventId: string) {
    const [event] = await this.db.select().from(webhookEvents).where(eq(webhookEvents.eventId, eventId));
    if (!event) return null;
    const attempts = await this.db
      .select()
      .from(processingAttempts)
      .where(eq(processingAttempts.eventId, eventId))
      .orderBy(asc(processingAttempts.attemptNumber));
    return { ...event, attempts };
  }

  async retry(eventId: string) {
    const [event] = await this.db
      .update(webhookEvents)
      .set({
        status: 'pending',
        nextAttemptAt: sql`now()`,
        retryBudgetAttempts: sql`${webhookEvents.attemptCount} + ${this.config.maxAttempts}`,
        lockedBy: null,
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: sql`now()`,
      })
      .where(and(eq(webhookEvents.eventId, eventId), eq(webhookEvents.status, 'dead')))
      .returning();
    return event ?? null;
  }
}
