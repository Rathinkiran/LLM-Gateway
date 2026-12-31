import { Injectable, Logger } from '@nestjs/common';
import type { AppEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { RedisService } from '../redis.js';
import { usdToNano, type Cost } from './cost.js';
import { RESERVE, SETTLE } from './scripts.js';

/** Keeps the exact Redis keys, so a request that crosses midnight on the last day settles in the right month. */
export interface Reservation {
  reserved: Cost;
  keys: { requests: string; tokens: string; budget: string; reservation: string };
}

@Injectable()
export class LimitsService {
  private readonly logger = new Logger(LimitsService.name);

  constructor(private readonly redis: RedisService) {}

  /** Takes the most this request could use, or throws 429 without taking anything. */
  async reserve(app: AppEntity, requestId: string, max: Cost): Promise<Reservation> {
    if (max.tokens > app.tokensPerMin) {
      throw new GatewayError(
        400,
        'request_too_large',
        `This request could use ${max.tokens} tokens, but the app is limited to ${app.tokensPerMin} per minute. ` +
          'Shorten the prompt or lower "max_tokens".',
      );
    }

    const now = new Date();
    const keys = {
      requests: `limit:{${app.id}}:requests`,
      tokens: `limit:{${app.id}}:tokens`,
      budget: `budget:{${app.id}}:${now.toISOString().slice(0, 7)}`,
      reservation: `reservation:{${app.id}}:${requestId}`,
    };
    let result: [string, number];
    try {
      result = (await this.redis.run(
        RESERVE,
        [keys.requests, keys.tokens, keys.budget, keys.reservation],
        [app.requestsPerMin, app.tokensPerMin, usdToNano(app.monthlyBudget), max.tokens, max.nanoUsd],
      )) as [string, number];
    } catch (error) {
      this.logger.error(`Could not check limits: ${(error as Error).message}`);
      throw new GatewayError(503, 'limits_unavailable', 'Limits cannot be checked right now', 1);
    }

    const [outcome, waitMs] = result;
    const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
    switch (outcome) {
      case 'ok':
        return { reserved: max, keys };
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
  async settle({ keys }: Reservation, used: Cost): Promise<void> {
    try {
      await this.redis.run(SETTLE, [keys.tokens, keys.budget, keys.reservation], [used.tokens, used.nanoUsd]);
    } catch (error) {
      this.logger.error(`Could not settle ${keys.reservation}: ${(error as Error).message}`);
    }
  }
}

function secondsUntilNextMonth(now: Date): number {
  return Math.ceil((Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1) - now.getTime()) / 1000);
}
