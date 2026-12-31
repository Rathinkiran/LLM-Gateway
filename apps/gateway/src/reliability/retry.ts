import { GatewayError } from '../gateway-error.js';
import { ProviderError } from '../providers/provider.js';
import type { CallResult } from './breaker.service.js';

/** Waiting longer than this for a rate-limited model is worse than using another one. */
const MAX_RETRY_AFTER_MS = 2000;
const OTHER_MODEL_CAN_HELP = new Set(['queue_full', 'queue_timeout', 'model_unavailable']);

/** How long to wait before calling the same model again, or undefined to give up on it. */
export function retryDelay(error: unknown, retries: number, servers: number): number | undefined {
  if (retries > 0) return undefined;
  // The chosen server was paused at the last moment. Another one may be fine.
  if (servers > 1 && error instanceof GatewayError && error.code === 'model_unavailable') return 0;
  if (!(error instanceof ProviderError)) return undefined;
  if (error.type === 'server_error' || error.type === 'connection') return 100 + Math.random() * 300;
  if (error.type === 'rate_limited' && error.retryAfter) {
    const ms = Number(error.retryAfter) * 1000;
    if (ms >= 0 && ms <= MAX_RETRY_AFTER_MS) return ms;
  }
  return undefined;
}

/** False when the request itself is at fault, or its limits are used up. */
export function shouldTryNextModel(error: unknown): boolean {
  if (error instanceof ProviderError) return error.type !== 'bad_request';
  return error instanceof GatewayError && OTHER_MODEL_CAN_HELP.has(error.code);
}

/** What a failed call says about the model's health. */
export function breakerResult(error: unknown): CallResult {
  if (!(error instanceof ProviderError)) return 'unknown';
  if (error.type === 'auth' || error.type === 'model_not_found') return 'fatal';
  // The model answered. It was the request that was wrong.
  if (error.type === 'bad_request') return 'success';
  return 'failure';
}
