import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { WebhookPayload, webhookSchema } from '@webhook/shared';
import { ZodPipe } from '../zod.pipe';
import { WebhooksService } from './webhooks.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post()
  @HttpCode(202)
  async receive(@Body(new ZodPipe(webhookSchema)) payload: WebhookPayload) {
    const duplicate = await this.webhooks.ingest(payload);
    return { eventId: payload.eventId, duplicate };
  }
}
