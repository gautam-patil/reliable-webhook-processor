import {
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { eventStatus } from '@webhook/shared';
import { ZodPipe } from '../zod.pipe';
import { EventsService } from './events.service';

const listQuerySchema = z.object({
  status: z.enum(eventStatus.enumValues).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  list(@Query(new ZodPipe(listQuerySchema)) query: z.infer<typeof listQuerySchema>) {
    return this.events.list(query);
  }

  @Get(':eventId')
  async get(@Param('eventId') eventId: string) {
    const event = await this.events.get(eventId);
    if (!event) throw new NotFoundException(`event ${eventId} not found`);
    return event;
  }

  @Post(':eventId/retry')
  @HttpCode(200)
  async retry(@Param('eventId') eventId: string) {
    const event = await this.events.retry(eventId);
    if (event) return event;

    const existing = await this.events.get(eventId);
    if (!existing) throw new NotFoundException(`event ${eventId} not found`);
    throw new ConflictException(`event ${eventId} is ${existing.status}, only dead events can be retried`);
  }
}
