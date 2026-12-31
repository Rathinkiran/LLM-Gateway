import { Inject, Injectable, Logger } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { CONFIG, type Config } from '../config.js';
import type { ModelEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { RedisService } from '../redis.js';
import { ACQUIRE, RELEASE } from './scripts.js';

const POLL_MS = 25;
/** A waiting request that has not polled for this long is treated as gone. */
const QUEUE_LEASE_MS = 2000;

/** Limits how many requests each model handles at once, across all gateways. */
@Injectable()
export class AdmissionService {
  private readonly logger = new Logger(AdmissionService.name);

  constructor(
    private readonly redis: RedisService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Runs `work` while holding a slot. Throws 503 if the queue is full or the wait is too long. */
  async withSlot<T>(model: ModelEntity, requestId: string, work: () => Promise<T>): Promise<T> {
    const [active, queue, leases, counter] = ['active', 'queue', 'leases', 'counter'].map(
      (part) => `slots:{${model.id}}:${part}`,
    );
    try {
      await this.waitForSlot(model, requestId, [active, queue, leases, counter]);
      return await work();
    } finally {
      await this.redis.run(RELEASE, [active, queue, leases], [requestId]).catch((error: Error) => {
        // Not fatal: the slot expires on its own.
        this.logger.error(`Could not release a slot of ${model.name}: ${error.message}`);
      });
    }
  }

  private async waitForSlot(model: ModelEntity, requestId: string, keys: string[]): Promise<void> {
    const { queueLimit, queueWaitMs, providerTimeoutMs, slotExpiryMarginMs } = this.config;
    const args = [requestId, model.maxSlots, queueLimit, providerTimeoutMs + slotExpiryMarginMs, QUEUE_LEASE_MS];
    const giveUpAt = performance.now() + queueWaitMs;

    for (;;) {
      let outcome: unknown;
      try {
        outcome = await this.redis.run(ACQUIRE, keys, args);
      } catch (error) {
        this.logger.error(`Could not check slots: ${(error as Error).message}`);
        throw new GatewayError(503, 'limits_unavailable', 'Limits cannot be checked right now', 1);
      }
      if (outcome === 'acquired') return;
      if (outcome === 'full') throw new GatewayError(503, 'queue_full', `${model.name} is busy and its queue is full`, 1);
      if (performance.now() >= giveUpAt) {
        throw new GatewayError(503, 'queue_timeout', `${model.name} was busy for too long`, 1);
      }
      await sleep(POLL_MS);
    }
  }
}
