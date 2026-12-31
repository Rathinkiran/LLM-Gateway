import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';
import type { ModelServer } from '../balancing/balancer.service.js';
import { GatewayError } from '../gateway-error.js';
import { RedisService } from '../redis.js';
import { pause } from '../timing.js';
import { LocalSlots } from './local-slots.js';
import { ACQUIRE, LOAD, RELEASE } from './scripts.js';

const POLL_MS = 25;
/** A waiting request that has not polled for this long is treated as gone. */
const QUEUE_LEASE_MS = 2000;

/** Limits how many requests each server handles at once, across all gateways. */
@Injectable()
export class AdmissionService {
  private readonly logger = new Logger(AdmissionService.name);
  private readonly local = new LocalSlots();

  constructor(
    private readonly redis: RedisService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /**
   * Waits for a slot and returns the function that gives it back.
   * Throws 503 if the queue is full or the wait is too long, and the signal's reason if it aborts.
   */
  async acquire(server: ModelServer, callId: string, msLeft: number, signal: AbortSignal): Promise<() => Promise<void>> {
    const keys = ['active', 'queue', 'leases', 'counter'].map((part) => `slots:{${server.id}}:${part}`);
    let shared = false;
    const release = async () => {
      this.local.release(server.id, callId);
      await this.redis.run(RELEASE, keys.slice(0, 3), [callId]).catch((error: Error) => {
        // Not fatal: the slot expires on its own.
        if (shared) this.logger.error(`Could not release a slot of ${server.name}: ${error.message}`);
      });
    };
    try {
      shared = await this.waitForSlot(server, callId, keys, msLeft, signal);
      return release;
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** How busy a server is. During a Redis outage, only this gateway's own requests are known. */
  async load(server: ModelServer): Promise<{ active: number; waiting: number }> {
    const keys = ['active', 'leases'].map((part) => `slots:{${server.id}}:${part}`);
    try {
      const [active, waiting] = (await this.redis.run(LOAD, keys, [])) as [number, number];
      return { active, waiting };
    } catch {
      return this.local.load(server.id);
    }
  }

  /** Returns true if the slot is in Redis, and false if it is this gateway's own. */
  private async waitForSlot(
    server: ModelServer,
    callId: string,
    keys: string[],
    msLeft: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { queueLimit, queueWaitMs, slotExpiryMarginMs, outageShare } = this.config;
    const args = [callId, server.maxSlots, queueLimit, Math.ceil(msLeft) + slotExpiryMarginMs, QUEUE_LEASE_MS];
    const giveUpAt = performance.now() + queueWaitMs;

    for (;;) {
      signal.throwIfAborted();
      let shared = true;
      const outcome = await this.redis.run(ACQUIRE, keys, args).catch(() => {
        shared = false;
        return this.local.acquire(server.id, callId, Math.max(1, Math.floor(server.maxSlots * outageShare)), queueLimit);
      });
      if (outcome === 'acquired') return shared;
      if (outcome === 'full') throw new GatewayError(503, 'queue_full', `${server.name} is busy and its queue is full`, 1);
      if (performance.now() >= giveUpAt) {
        throw new GatewayError(503, 'queue_timeout', `${server.name} was busy for too long`, 1);
      }
      await pause(POLL_MS, signal);
    }
  }
}
