import { Injectable } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseSimulate } from '@webhook/shared';
import { Claim } from './queue.repository';

export interface ProcessResult {
  orderId: string;
  warning?: string;
}

export class NonRetryableError extends Error {}

@Injectable()
export class Processor {
  async process(claim: Claim): Promise<ProcessResult> {
    const { orderId, simulate } = claim.payload.data;
    if (!orderId) {
      throw new NonRetryableError('data.orderId is required');
    }

    const sim = parseSimulate(simulate);
    switch (sim.kind) {
      case 'always_fail':
        throw new Error('simulated failure');
      case 'fail_then_succeed':
        if (claim.attemptNumber <= sim.failures) {
          throw new Error(`simulated failure ${claim.attemptNumber} of ${sim.failures}`);
        }
        break;
      case 'slow':
        await sleep(sim.seconds * 1000);
        break;
      case 'ok':
        break;
    }

    return { orderId, warning: sim.kind === 'ok' ? sim.warning : undefined };
  }
}
