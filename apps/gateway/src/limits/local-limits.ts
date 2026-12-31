import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CONFIG, type Config } from '../config.js';
import type { AppEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { within } from '../timing.js';
import { usdToNano, type Cost } from './cost.js';

interface Bucket {
  level: number;
  at: number;
}

/**
 * Stands in for Redis during an outage. Gateways cannot see each other then, so each one allows only
 * a small share of an app's limits. Up to 1 / share gateways together still stay inside the budget.
 */
@Injectable()
export class LocalLimits {
  private readonly buckets = new Map<string, Bucket>();
  /** Money taken by this gateway that is not in PostgreSQL yet, per app. */
  private readonly unsaved = new Map<string, number>();

  constructor(
    private readonly db: DataSource,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async reserve(app: AppEntity, max: Cost, requests: number): Promise<void> {
    const requestLimit = Math.max(1, app.requestsPerMin * this.config.outageShare);
    const tokenLimit = app.tokensPerMin * this.config.outageShare;
    if (max.tokens > tokenLimit) throw unavailable('This request is too large while limits are reduced');

    // Noted before the query starts, so a cost that is saved meanwhile is counted twice and never missed.
    const unsavedBefore = this.unsaved.get(app.id) ?? 0;
    this.addUnsaved(app.id, max.nanoUsd);
    try {
      const left = usdToNano(app.monthlyBudget) - (await this.spentThisMonth(app.id));
      if (unsavedBefore + max.nanoUsd > left * this.config.outageShare) {
        throw unavailable('Not enough budget left while limits are reduced');
      }
      const requestBucket = this.bucket(`${app.id}:requests`, requestLimit);
      const tokenBucket = this.bucket(`${app.id}:tokens`, tokenLimit);
      if (requestBucket.level < requests) throw tooFast('requests', requestLimit, requests - requestBucket.level);
      if (tokenBucket.level < max.tokens) throw tooFast('tokens', tokenLimit, max.tokens - tokenBucket.level);
      requestBucket.level -= requests;
      tokenBucket.level -= max.tokens;
    } catch (error) {
      this.addUnsaved(app.id, -max.nanoUsd);
      throw error;
    }
  }

  settle(appId: string, max: Cost, used: Cost): void {
    this.addUnsaved(appId, used.nanoUsd - max.nanoUsd);
    const bucket = this.buckets.get(`${appId}:tokens`);
    if (bucket) bucket.level += max.tokens - used.tokens;
  }

  /** Call once the cost is in PostgreSQL, where spentThisMonth() finds it. */
  saved(appId: string, nanoUsd: number): void {
    this.addUnsaved(appId, -nanoUsd);
  }

  private addUnsaved(appId: string, nanoUsd: number): void {
    const total = (this.unsaved.get(appId) ?? 0) + nanoUsd;
    if (total > 0) this.unsaved.set(appId, total);
    else this.unsaved.delete(appId);
  }

  private bucket(key: string, limit: number): Bucket {
    const now = performance.now();
    const old = this.buckets.get(key) ?? { level: limit, at: now };
    const bucket = { level: Math.min(limit, old.level + ((now - old.at) * limit) / 60_000), at: now };
    this.buckets.set(key, bucket);
    return bucket;
  }

  private async spentThisMonth(appId: string): Promise<number> {
    const query = this.db.query(
      `SELECT coalesce(sum(estimated_cost), 0) AS usd FROM requests
       WHERE app_id = $1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      [appId],
    );
    try {
      const [{ usd }] = await within(1000, query);
      return Math.round(Number(usd) * 1e9);
    } catch {
      throw unavailable('Limits cannot be checked right now');
    }
  }
}

const unavailable = (message: string) => new GatewayError(503, 'limits_unavailable', message, 1);

const tooFast = (what: 'requests' | 'tokens', perMinute: number, missing: number) =>
  new GatewayError(429, `${what}_per_min_exceeded`, `Too many ${what} per minute`, Math.ceil((missing * 60) / perMinute));
