import { Module } from '@nestjs/common';
import { DbModule } from './db.module';
import { Processor } from './processor';
import { QueueRepository } from './queue.repository';
import { WorkerService } from './worker.service';

@Module({
  imports: [DbModule],
  providers: [QueueRepository, Processor, WorkerService],
})
export class WorkerModule {}
