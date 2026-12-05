import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { AttemptResult, Config, Db, WebhookPayload } from '@webhook/shared';
import { CONFIG, DB } from './db.module';

export interface Claim {
  eventId: string;
  attemptNumber: number;
  retryBudget: number;
  leaseToken: string;
  payload: WebhookPayload;
}

export class LeaseLostError extends Error {
  constructor(eventId: string) {
    super(`lease lost for ${eventId}`);
  }
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

@Injectable()
export class QueueRepository {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async claim(workerId: string): Promise<Claim | null> {
    return this.db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        with candidate as (
          select event_id from webhook_events
          where (status in ('pending', 'failed') and next_attempt_at <= now())
             or (status = 'processing' and lease_expires_at < now())
          order by next_attempt_at
          for update skip locked
          limit 1
        )
        update webhook_events e
        set status = 'processing',
            locked_by = ${workerId},
            lease_token = gen_random_uuid(),
            lease_expires_at = now() + ${this.config.leaseMs}::int * interval '1 millisecond',
            attempt_count = attempt_count + 1,
            updated_at = now()
        from candidate
        where e.event_id = candidate.event_id
        returning e.event_id, e.attempt_count, e.retry_budget_attempts, e.lease_token, e.payload
      `);
      const row = rows[0];
      if (!row) return null;

      const claim: Claim = {
        eventId: row.event_id as string,
        attemptNumber: row.attempt_count as number,
        retryBudget: row.retry_budget_attempts as number,
        leaseToken: row.lease_token as string,
        payload: row.payload as WebhookPayload,
      };

      await tx.execute(sql`
        update processing_attempts
        set finished_at = now(), result = 'crashed', error = 'lease expired before the attempt finished'
        where event_id = ${claim.eventId} and finished_at is null
      `);
      await tx.execute(sql`
        insert into processing_attempts (event_id, attempt_number, worker_id)
        values (${claim.eventId}, ${claim.attemptNumber}, ${workerId})
      `);
      return claim;
    });
  }

  async heartbeat(claim: Claim): Promise<boolean> {
    const rows = await this.db.execute(sql`
      update webhook_events
      set lease_expires_at = now() + ${this.config.leaseMs}::int * interval '1 millisecond'
      where event_id = ${claim.eventId} and lease_token = ${claim.leaseToken}
    `);
    return rows.count > 0;
  }

  async succeed(claim: Claim, orderId: string, warning: string | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.transition(tx, claim, sql`
        status = 'succeeded', last_error = null,
        locked_by = null, lease_token = null, lease_expires_at = null
      `);
      await tx.execute(sql`
        insert into processed_orders (order_id, event_id)
        values (${orderId}, ${claim.eventId})
        on conflict (event_id) do nothing
      `);
      await this.closeAttempt(tx, claim, 'succeeded', warning);
    });
  }

  async fail(claim: Claim, error: string, nextAttemptAt: Date | null): Promise<void> {
    await this.db.transaction(async (tx) => {
      const next = nextAttemptAt
        ? sql`status = 'failed', next_attempt_at = ${nextAttemptAt.toISOString()}::timestamptz`
        : sql`status = 'dead'`;
      await this.transition(tx, claim, sql`
        ${next}, last_error = ${error},
        locked_by = null, lease_token = null, lease_expires_at = null
      `);
      await this.closeAttempt(tx, claim, 'failed', error);
    });
  }

  async release(claim: Claim): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.transition(tx, claim, sql`
        status = 'pending', next_attempt_at = now(),
        retry_budget_attempts = retry_budget_attempts + 1,
        locked_by = null, lease_token = null, lease_expires_at = null
      `);
      await this.closeAttempt(tx, claim, 'released', 'worker shutting down');
    });
  }

  async abandon(claim: Claim, error: string): Promise<void> {
    await this.closeAttempt(this.db, claim, 'failed', error);
  }

  private async transition(tx: Tx, claim: Claim, assignments: ReturnType<typeof sql>) {
    const rows = await tx.execute(sql`
      update webhook_events set ${assignments}, updated_at = now()
      where event_id = ${claim.eventId} and lease_token = ${claim.leaseToken}
    `);
    if (rows.count === 0) throw new LeaseLostError(claim.eventId);
  }

  private async closeAttempt(tx: Tx | Db, claim: Claim, result: AttemptResult, error: string | null) {
    await tx.execute(sql`
      update processing_attempts
      set finished_at = now(), result = ${result}, error = ${error}
      where event_id = ${claim.eventId} and attempt_number = ${claim.attemptNumber} and finished_at is null
    `);
  }
}
