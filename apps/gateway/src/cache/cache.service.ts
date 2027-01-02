import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AppEntity } from '../db/entities.js';
import type { ChatRequest, ChatResponse } from '../providers/provider.js';
import { RedisService } from '../redis.js';
import { orAbort } from '../timing.js';
import { EXTEND, LOOKUP, PEEK, STORE } from './scripts.js';

const KEEP_SECONDS = 3600;
const MAX_ANSWER_BYTES = 1024 * 1024;
/** Renewed while the model works, so if a gateway crashes, a waiting request takes over within this time. */
const LEASE_MS = 3000;
const POLL_MS = 100;

export interface SavedAnswer {
  modelId: string;
  tier: string;
  response: ChatResponse;
  /** The answer was given to a similar question, not to this one. */
  similar?: boolean;
}

/** Held by the one request that asks the model while identical requests wait. */
export interface Flight {
  store(answer: SavedAnswer): Promise<void>;
  /** Lets a waiting request take over. Does nothing after store(). */
  end(): Promise<void>;
}

export interface CacheOptions {
  /** The app sent "x-gateway-cache: true" or "similar". */
  wanted: boolean;
  /** The app sent "x-gateway-cache: similar", so the answer to a similar question is good enough. */
  similar: boolean;
  /** The app sent "Cache-Control: no-store". */
  noStore: boolean;
}

/** Saves answers for identical requests of the same app. */
@Injectable()
export class CacheService {
  private readonly logger = new Logger(CacheService.name);
  /** One shared poll per answer, so 500 waiting requests do not send 500 commands each time. */
  private readonly polls = new Map<string, Promise<unknown>>();

  constructor(private readonly redis: RedisService) {}

  /**
   * The cache key, or undefined if this request must not use the cache. The app ID keeps apps apart.
   * Requests that accept similar questions have their own keys, so their answers never reach one that does not.
   */
  keyFor(app: AppEntity, req: ChatRequest, { wanted, noStore }: CacheOptions, similar = false): string | undefined {
    if (!app.cacheEnabled || noStore || !(wanted || req.temperature === 0)) return undefined;
    return createHash('sha256').update(JSON.stringify([app.id, sortKeys(req), ...(similar ? ['similar'] : [])])).digest('hex');
  }

  /**
   * Returns the saved answer, waiting for it if an identical request is already with a model.
   * Otherwise returns a flight, and the caller must ask the model. Returns nothing if Redis is down.
   */
  async find(key: string, owner: string, signal: AbortSignal): Promise<{ saved?: SavedAnswer; flight?: Flight }> {
    const keys = [`cache:{${key}}`, `flight:{${key}}`];
    try {
      for (;;) {
        signal.throwIfAborted();
        const [outcome, saved] = (await this.redis.run(LOOKUP, keys, [owner, LEASE_MS])) as [string, string?];
        if (outcome === 'hit') return { saved: JSON.parse(saved!) as SavedAnswer };
        if (outcome === 'lead') return { flight: this.startFlight(keys, owner) };
        while ((await orAbort(this.poll(key, keys), signal)) === 'wait');
      }
    } catch (error) {
      signal.throwIfAborted();
      this.logger.warn(`Skipping the cache: ${(error as Error).message}`);
      return {};
    }
  }

  private poll(key: string, keys: string[]): Promise<unknown> {
    let poll = this.polls.get(key);
    if (!poll) {
      poll = sleep(POLL_MS * (0.5 + Math.random()))
        .then(() => this.redis.run(PEEK, keys, []))
        .finally(() => this.polls.delete(key));
      this.polls.set(key, poll);
    }
    return poll;
  }

  private startFlight(keys: string[], owner: string): Flight {
    const extend = (ms: number) => this.redis.run(EXTEND, [keys[1]], [owner, ms]).catch(() => {});
    const renewal = setInterval(() => void extend(LEASE_MS), LEASE_MS / 3);
    let over = false;
    return {
      store: async (answer) => {
        const text = JSON.stringify(answer);
        if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return;
        over = await this.redis.run(STORE, keys, [owner, text, KEEP_SECONDS]).then(() => true, () => false);
      },
      end: async () => {
        clearInterval(renewal);
        if (!over) await extend(0);
      },
    };
  }
}

/** The same request with its fields in another order is still the same request. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  return Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, field]) => [name, sortKeys(field)]);
}
