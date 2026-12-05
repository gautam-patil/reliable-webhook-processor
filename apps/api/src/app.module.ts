import { Module } from '@nestjs/common';
import { DbModule } from './db.module';
import { EventsModule } from './events/events.module';
import { HealthController } from './health.controller';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [DbModule, WebhooksModule, EventsModule],
  controllers: [HealthController],
})
export class AppModule {}
