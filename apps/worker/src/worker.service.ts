import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { backoffMs, Config } from '@webhook/shared';
import { CONFIG } from './db.module';
import { Processor } from './processor';
import { Claim, LeaseLostError, QueueRepository } from './queue.repository';

const SHUTDOWN_GRACE_MS = 8000;

@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly workerId = process.env.WORKER_ID ?? `${hostname()}-${process.pid}`;
  private readonly logger = new Logger(this.workerId);
  private stopping = false;
  private readonly loops: Promise<void>[] = [];
  private readonly active = new Map<string, Claim>();

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    private readonly queue: QueueRepository,
    private readonly processor: Processor,
  ) {}

  onApplicationBootstrap() {
    for (let i = 0; i < this.config.workerConcurrency; i++) {
      this.loops.push(this.loop(i));
    }
    this.logger.log(`started with concurrency ${this.config.workerConcurrency}`);
  }

  async onApplicationShutdown() {
    this.stopping = true;
    this.logger.log(`stopping, ${this.active.size} in flight`);

    await Promise.race([Promise.all(this.loops), sleep(SHUTDOWN_GRACE_MS)]);

    for (const claim of this.active.values()) {
      await this.queue.release(claim).catch(() => {});
      this.logger.warn(`released ${claim.eventId}`);
    }
  }

  private async loop(slot: number) {
    while (!this.stopping) {
      let claim: Claim | null = null;
      try {
        claim = await this.queue.claim(this.workerId);
      } catch (err) {
        this.logger.error(`slot ${slot} claim failed: ${(err as Error).message}`);
      }
      if (!claim) {
        await sleep(this.config.pollIntervalMs);
        continue;
      }
      this.active.set(claim.eventId, claim);
      try {
        await this.run(claim);
      } finally {
        this.active.delete(claim.eventId);
      }
    }
  }

  private async run(claim: Claim) {
    let leaseLost = false;
    const heartbeat = setInterval(async () => {
      const ok = await this.queue.heartbeat(claim).catch(() => true);
      if (!ok) leaseLost = true;
    }, Math.max(1000, Math.floor(this.config.leaseMs / 3)));

    let error: string | null = null;
    try {
      await this.processor.process(claim);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      clearInterval(heartbeat);
    }

    if (leaseLost) {
      this.logger.warn(`${claim.eventId} attempt ${claim.attemptNumber}: lease lost, result discarded`);
      await this.queue.abandon(claim, 'lease lost');
      return;
    }

    try {
      if (error === null) {
        await this.queue.succeed(claim);
        this.logger.log(`${claim.eventId} attempt ${claim.attemptNumber}: succeeded`);
      } else {
        await this.recordFailure(claim, error);
      }
    } catch (err) {
      if (err instanceof LeaseLostError) {
        this.logger.warn(err.message);
      } else {
        throw err;
      }
    }
  }

  private async recordFailure(claim: Claim, error: string) {
    if (claim.attemptNumber >= claim.retryBudget) {
      await this.queue.fail(claim, error, null);
      this.logger.warn(`${claim.eventId} attempt ${claim.attemptNumber}: failed permanently: ${error}`);
      return;
    }
    const delay = backoffMs(claim.attemptNumber, {
      baseMs: this.config.backoffBaseMs,
      maxMs: this.config.backoffMaxMs,
      jitterMs: Math.floor(this.config.backoffBaseMs / 2),
    });
    await this.queue.fail(claim, error, new Date(Date.now() + delay));
    this.logger.warn(`${claim.eventId} attempt ${claim.attemptNumber}: failed, retry in ${delay}ms: ${error}`);
  }
}
