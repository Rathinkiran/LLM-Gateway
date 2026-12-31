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

/** What one app may spend, and has taken, through this gateway during one Redis outage. */
export interface Outage {
  allowance: number;
  taken: number;
}

/**
 * Stands in for Redis during an outage. Gateways cannot see each other then, so each one gets a fixed
 * share of what is left of an app's budget, and never more until Redis is back. That way up to
 * 1 / share gateways cannot spend the same money. Calls that were already running when Redis failed
 * are not in PostgreSQL yet, so only those can still take an app over its budget.
 */
@Injectable()
export class LocalLimits {
  private readonly buckets = new Map<string, Bucket>();
  private readonly outages = new Map<string, Outage>();
  /** Money taken here that is not in PostgreSQL yet, per app. Needed if a second outage follows quickly. */
  private readonly unsaved = new Map<string, number>();

  constructor(
    private readonly db: DataSource,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async reserve(app: AppEntity, max: Cost, requests: number): Promise<Outage> {
    const requestLimit = Math.max(1, app.requestsPerMin * this.config.outageShare);
    const tokenLimit = app.tokensPerMin * this.config.outageShare;
    if (max.tokens > tokenLimit) throw unavailable('This request is too large while limits are reduced');

    // Read before the query starts, so a cost that is saved meanwhile is counted twice and never missed.
    const unsaved = this.unsaved.get(app.id) ?? 0;
    // Asked every time, because without PostgreSQL there is no safe place left for the log.
    const spent = await this.spentThisMonth(app.id);
    let outage = this.outages.get(app.id);
    if (!outage) {
      const left = usdToNano(app.monthlyBudget) - spent - unsaved;
      this.outages.set(app.id, (outage = { allowance: left * this.config.outageShare, taken: 0 }));
    }

    if (outage.taken + max.nanoUsd > outage.allowance) {
      throw unavailable('Not enough budget left while limits are reduced');
    }
    const requestBucket = this.bucket(`${app.id}:requests`, requestLimit);
    const tokenBucket = this.bucket(`${app.id}:tokens`, tokenLimit);
    if (requestBucket.level < requests) throw tooFast('requests', requestLimit, requests - requestBucket.level);
    if (tokenBucket.level < max.tokens) throw tooFast('tokens', tokenLimit, max.tokens - tokenBucket.level);
    requestBucket.level -= requests;
    tokenBucket.level -= max.tokens;
    outage.taken += max.nanoUsd;
    this.addUnsaved(app.id, max.nanoUsd);
    return outage;
  }

  settle(appId: string, outage: Outage, max: Cost, used: Cost): void {
    outage.taken += used.nanoUsd - max.nanoUsd;
    this.addUnsaved(appId, used.nanoUsd - max.nanoUsd);
    const bucket = this.buckets.get(`${appId}:tokens`);
    if (bucket) bucket.level += max.tokens - used.tokens;
  }

  /** Call once the cost is in PostgreSQL, where spentThisMonth() finds it. */
  saved(appId: string, nanoUsd: number): void {
    this.addUnsaved(appId, -nanoUsd);
  }

  /** Redis works again, so the next outage starts with a new allowance. */
  endOutage(appId: string): void {
    this.outages.delete(appId);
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
