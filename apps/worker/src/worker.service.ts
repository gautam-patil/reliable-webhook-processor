import { Inject, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { backoffMs, Config } from '@webhook/shared';
import { CONFIG } from './db.module';
import { NonRetryableError, Processor, ProcessResult } from './processor';
import { Claim, LeaseLostError, QueueRepository } from './queue.repository';

const SHUTDOWN_GRACE_MS = 8000;

@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly workerId = process.env.WORKER_ID ?? `${hostname()}-${process.pid}`;
  heartbeatEnabled = true;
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
      } catch (err) {
        this.logger.error(`${claim.eventId}: ${(err as Error).message}`);
      } finally {
        this.active.delete(claim.eventId);
      }
    }
  }

  private async run(claim: Claim) {
    let leaseLost = false;
    const heartbeat = setInterval(async () => {
      if (!this.heartbeatEnabled) return;
      const ok = await this.queue.heartbeat(claim).catch(() => true);
      if (!ok) leaseLost = true;
    }, Math.max(1000, Math.floor(this.config.leaseMs / 3)));

    const label = `${claim.eventId} attempt ${claim.attemptNumber} (${claim.payload.data.simulate ?? 'ok'})`;
    let result: ProcessResult | null = null;
    let error: Error | null = null;
    try {
      result = await this.processor.process(claim);
    } catch (err) {
      error = err instanceof Error ? err : new Error(String(err));
    } finally {
      clearInterval(heartbeat);
    }

    if (leaseLost) {
      this.logger.warn(`${label}: lease lost, result discarded`);
      await this.queue.abandon(claim, 'lease lost');
      return;
    }

    try {
      if (result) {
        await this.queue.succeed(claim, result.orderId, result.warning ?? null);
        this.logger.log(`${label}: succeeded`);
      } else if (error instanceof NonRetryableError) {
        await this.queue.fail(claim, error.message, null);
        this.logger.warn(`${label}: failed permanently: ${error.message}`);
      } else {
        await this.recordFailure(claim, label, error!.message);
      }
    } catch (err) {
      if (err instanceof LeaseLostError) {
        this.logger.warn(err.message);
      } else {
        throw err;
      }
    }
  }

  private async recordFailure(claim: Claim, label: string, error: string) {
    if (claim.attemptNumber >= claim.retryBudget) {
      await this.queue.fail(claim, error, null);
      this.logger.warn(`${label}: failed permanently after ${claim.attemptNumber} attempts: ${error}`);
      return;
    }
    const attemptInBudget = claim.attemptNumber - (claim.retryBudget - this.config.maxAttempts);
    const delay = backoffMs(attemptInBudget, {
      baseMs: this.config.backoffBaseMs,
      maxMs: this.config.backoffMaxMs,
      jitterMs: Math.floor(this.config.backoffBaseMs / 2),
    });
    await this.queue.fail(claim, error, new Date(Date.now() + delay));
    this.logger.warn(`${label}: failed, retry in ${delay}ms: ${error}`);
  }
}
