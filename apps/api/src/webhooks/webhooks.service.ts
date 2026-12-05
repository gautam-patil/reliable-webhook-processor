import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { Config, Db, WebhookPayload, webhookEvents } from '@webhook/shared';
import { CONFIG, DB } from '../db.module';

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async ingest(payload: WebhookPayload): Promise<boolean> {
    const inserted = await this.db
      .insert(webhookEvents)
      .values({
        eventId: payload.eventId,
        type: payload.type,
        payload,
        retryBudgetAttempts: this.config.maxAttempts,
      })
      .onConflictDoNothing({ target: webhookEvents.eventId })
      .returning({ eventId: webhookEvents.eventId });

    if (inserted.length > 0) return false;

    const [existing] = await this.db
      .select({ payload: webhookEvents.payload })
      .from(webhookEvents)
      .where(eq(webhookEvents.eventId, payload.eventId));

    if (existing && !isDeepStrictEqual(existing.payload, payload)) {
      this.logger.warn(`duplicate ${payload.eventId} arrived with a different payload; keeping the first`);
    }
    return true;
  }
}
