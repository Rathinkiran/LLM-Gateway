import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { AppEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { RedisService } from '../redis.js';
import { describeError } from '../timing.js';
import { usdToNano, type Cost } from './cost.js';
import { LocalLimits, type Outage } from './local-limits.js';
import { ADD_SPENT, RESERVE, SETTLE } from './scripts.js';

/** Keeps the exact Redis keys, so a request that crosses midnight on the last day settles in the right month. */
export interface Reservation {
  appId: string;
  reserved: Cost;
  keys: { requests: string; tokens: string; budget: string; reservation: string };
  /** Set if made while Redis was down. Then it is settled locally, even if Redis is back. */
  local?: Outage;
}

@Injectable()
export class LimitsService implements OnModuleDestroy {
  private readonly logger = new Logger(LimitsService.name);
  /** What Redis still has to add to each budget, by budget key. Negative for a refund. */
  private readonly owed = new Map<string, number>();
  private paying?: Promise<void>;
  private degraded = false;
  private readonly timer = setInterval(() => void this.payOwed().catch(() => {}), 1000).unref();

  constructor(
    private readonly redis: RedisService,
    private readonly local: LocalLimits,
  ) {}

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /**
   * Takes the most one model call could use, or throws without taking anything.
   * Only the first call of a request counts towards the request limit.
   */
  async reserve(app: AppEntity, callId: string, max: Cost, first: boolean): Promise<Reservation> {
    if (max.tokens > app.tokensPerMin) {
      throw new GatewayError(
        400,
        'request_too_large',
        `This request could use ${max.tokens} tokens, but the app is limited to ${app.tokensPerMin} per minute. ` +
          'Shorten the prompt or lower "max_tokens".',
      );
    }

    const now = new Date();
    const requests = first ? 1 : 0;
    const keys = {
      requests: `limit:{${app.id}}:requests`,
      tokens: `limit:{${app.id}}:tokens`,
      budget: `budget:{${app.id}}:${now.toISOString().slice(0, 7)}`,
      reservation: `reservation:{${app.id}}:${callId}`,
    };
    const reservation: Reservation = { appId: app.id, reserved: max, keys };
    let result: [string, number];
    try {
      await this.payOwed();
      result = (await this.redis.run(
        RESERVE,
        [keys.requests, keys.tokens, keys.budget, keys.reservation],
        [app.requestsPerMin, app.tokensPerMin, usdToNano(app.monthlyBudget), max.tokens, max.nanoUsd, requests],
      )) as [string, number];
    } catch (error) {
      if (!this.degraded) this.logger.warn(`Using strict local limits: ${describeError(error)}`);
      this.degraded = true;
      const local = await this.local.reserve(app, max, requests);
      // The full amount, so Redis also knows about calls that are still running when it comes back.
      this.owe(keys.budget, max.nanoUsd);
      return { ...reservation, local };
    }

    if (this.degraded) this.logger.log('Using shared limits again');
    this.degraded = false;
    this.local.endOutage(app.id);
    const [outcome, waitMs] = result;
    const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
    switch (outcome) {
      case 'ok':
        return reservation;
      case 'requests':
        throw new GatewayError(429, 'requests_per_min_exceeded', 'Too many requests per minute', waitSeconds);
      case 'tokens':
        throw new GatewayError(429, 'tokens_per_min_exceeded', 'Too many tokens per minute', waitSeconds);
      default:
        throw new GatewayError(
          429,
          'budget_exceeded',
          'This request could go over the monthly budget',
          secondsUntilNextMonth(now),
        );
    }
  }

  /**
   * Refunds whatever was reserved but not used. Never throws: the model has already answered by now.
   * If Redis fails here the full reservation stays charged, which is the safe direction.
   */
  async settle({ appId, reserved, keys, local }: Reservation, used: Cost): Promise<void> {
    if (local) {
      this.local.settle(appId, local, reserved, used);
      this.owe(keys.budget, used.nanoUsd - reserved.nanoUsd);
      return;
    }
    try {
      await this.redis.run(SETTLE, [keys.tokens, keys.budget, keys.reservation], [used.tokens, used.nanoUsd]);
    } catch (error) {
      this.logger.error(`Could not settle ${keys.reservation}: ${(error as Error).message}`);
    }
  }

  private owe(budgetKey: string, nanoUsd: number): void {
    const total = (this.owed.get(budgetKey) ?? 0) + nanoUsd;
    if (total === 0) this.owed.delete(budgetKey);
    else this.owed.set(budgetKey, total);
  }

  /** Adds spending from an outage to the Redis budget. Requests wait for it, so none can slip in before. */
  private payOwed(): Promise<void> {
    if (this.paying) return this.paying;
    if (this.owed.size === 0) return Promise.resolve();
    this.paying = (async () => {
      for (const [key, nanoUsd] of [...this.owed]) {
        await this.redis.run(ADD_SPENT, [key], [nanoUsd]);
        this.owe(key, -nanoUsd);
      }
    })().finally(() => (this.paying = undefined));
    return this.paying;
  }
}

function secondsUntilNextMonth(now: Date): number {
  return Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1) - now.getTime()) / 1000);
}
