import { Module } from '@nestjs/common';
import { DbModule } from './db.module';
import { HealthController } from './health.controller';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [DbModule, WebhooksModule],
  controllers: [HealthController],
})
export class AppModule {}
