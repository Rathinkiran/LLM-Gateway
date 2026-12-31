import type { ModelEntity } from '../db/entities.js';
import type { ChatRequest } from '../providers/provider.js';

/** Money is counted in whole billionths of a dollar, so adding and refunding never drifts. */
const NANO_PER_USD = 1_000_000_000;

/** Room for the text a model's chat template adds around the messages. */
const TEMPLATE_TOKENS = 256;

export interface Cost {
  tokens: number;
  nanoUsd: number;
}

type Prices = Pick<ModelEntity, 'inputPrice' | 'outputPrice'>;

/** Cost at the model's reference price, which is in USD per million tokens. Rounded up. */
export function costOf(prices: Prices, inputTokens: number, outputTokens: number): Cost {
  const nanoPerToken = (price: string) => Number(price) * 1000;
  const exact = inputTokens * nanoPerToken(prices.inputPrice) + outputTokens * nanoPerToken(prices.outputPrice);
  // The first rounding removes floating-point dust that would otherwise push whole amounts up by one.
  return { tokens: inputTokens + outputTokens, nanoUsd: Math.ceil(Number(exact.toFixed(3))) };
}

/**
 * The most a request can cost. Text never has more tokens than bytes, so the request's size in bytes
 * is a safe upper limit for input. It is usually several times too high, and the rest is refunded.
 */
export function maxCostOf(prices: Prices, req: ChatRequest): Cost {
  return costOf(prices, Buffer.byteLength(JSON.stringify(req)) + TEMPLATE_TOKENS, req.max_tokens);
}

export const usdToNano = (usd: string) => Math.floor(Number((Number(usd) * NANO_PER_USD).toFixed(3)));
export const nanoToUsd = (nano: number) => (nano / NANO_PER_USD).toFixed(9);
