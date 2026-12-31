import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';
import type { ModelServer } from '../balancing/balancer.service.js';
import { GatewayError } from '../gateway-error.js';
import { RedisService } from '../redis.js';
import { CHECK, REPORT } from './scripts.js';

const WINDOW_SECONDS = 30;
const MIN_CALLS = 10;
/** Used by a gateway on its own while Redis is down. */
const LOCAL_FAILURES_IN_A_ROW = 5;

/** `fatal` opens the breaker at once. `unknown` says nothing about the model, such as a cancelled call. */
export type CallResult = 'success' | 'failure' | 'fatal' | 'unknown';

/** Stops calling a server that keeps failing, then lets one test call decide when to start again. */
@Injectable()
export class BreakerService {
  private readonly logger = new Logger(BreakerService.name);
  private readonly local = new Map<string, { failures: number; openUntil: number }>();

  constructor(
    private readonly redis: RedisService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Throws 503 if the server should be skipped. With a call ID, this call may become the test call. */
  async check(server: ModelServer, callId = ''): Promise<void> {
    const { state, waitMs } = await this.look(server.id, callId);
    if (state !== 'open') return;
    const seconds = Math.max(1, Math.ceil(waitMs / 1000));
    throw new GatewayError(503, 'model_unavailable', `${server.name} keeps failing and is paused`, seconds);
  }

  async state(server: ModelServer): Promise<string> {
    return (await this.look(server.id, '')).state;
  }

  private async look(serverId: string, callId: string): Promise<{ state: string; waitMs: number }> {
    const testMs = this.config.requestDeadlineMs + this.config.slotExpiryMarginMs;
    try {
      const [state, waitMs] = (await this.redis.run(CHECK, [key(serverId)], [callId, testMs])) as [string, number];
      return { state, waitMs };
    } catch {
      const waitMs = (this.local.get(serverId)?.openUntil ?? 0) - performance.now();
      return { state: waitMs > 0 ? 'open' : 'closed', waitMs };
    }
  }

  async report(server: ModelServer, callId: string, result: CallResult): Promise<void> {
    const pauseMs = this.config.breakerOpenMs;
    try {
      const change = await this.redis.run(REPORT, [key(server.id)], [callId, result, WINDOW_SECONDS, MIN_CALLS, pauseMs]);
      this.local.delete(server.id);
      if (change === 'opened') this.logger.error(`${server.name} on ${server.url} is paused for ${pauseMs / 1000} s`);
      if (change === 'closed') this.logger.log(`${server.name} on ${server.url} works again`);
    } catch {
      if (result === 'success') this.local.delete(server.id);
      if (result !== 'failure' && result !== 'fatal') return;
      const failures = (this.local.get(server.id)?.failures ?? 0) + 1;
      const open = result === 'fatal' || failures >= LOCAL_FAILURES_IN_A_ROW;
      this.local.set(server.id, { failures, openUntil: open ? performance.now() + pauseMs : 0 });
    }
  }
}

const key = (serverId: string) => `breaker:{${serverId}}`;
