import { Injectable } from '@nestjs/common';
import { Claim } from './queue.repository';

@Injectable()
export class Processor {
  async process(_claim: Claim): Promise<void> {}
}
