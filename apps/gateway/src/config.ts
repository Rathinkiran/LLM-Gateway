export interface Config {
  databaseUrl: string;
  redisUrl: string;
  adminApiKey: string;
  /** 127.0.0.1 keeps the gateway on this computer. Inside a container it must be 0.0.0.0. */
  listenHost: string;
  port: number;
  metricsPort: number;
  /** With fallbackModels, the models "auto" can use. The router puts those of the right size first. */
  defaultModel: string;
  fallbackModels: string[];
  /** Longest time for a whole request, including the queue, retries and fallback. */
  requestDeadlineMs: number;
  /** Longest time for one model call. For a stream, the longest wait for its first token. */
  providerTimeoutMs: number;
  /** Reply limit for requests that do not set max_tokens. */
  defaultMaxTokens: number;
  /** How many requests may wait for a slot, per model. */
  queueLimit: number;
  queueWaitMs: number;
  /** A slot expires this long after its request must have ended, in case its gateway crashed. */
  slotExpiryMarginMs: number;
  /** How long a model is skipped after it fails too often. */
  breakerOpenMs: number;
  /** While Redis is down, each gateway allows this share of an app's limits and remaining budget. */
  outageShare: number;
  /** Server with the embedding model that finds similar questions. Empty turns that off. */
  embeddingUrl: string;
  embeddingModel: string;
}

/** Injection token for Config. */
export const CONFIG = Symbol('CONFIG');

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. See .env.example.`);
  return value;
}

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number`);
  return value;
}

function share(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!(value > 0 && value <= 1)) throw new Error(`${name} must be above 0 and at most 1`);
  return value;
}

export function loadConfig(): Config {
  const config: Config = {
    databaseUrl: required('DATABASE_URL'),
    redisUrl: required('REDIS_URL'),
    adminApiKey: required('ADMIN_API_KEY'),
    listenHost: process.env.LISTEN_HOST || '127.0.0.1',
    port: positiveInt('PORT', 3000),
    metricsPort: positiveInt('METRICS_PORT', 9464),
    defaultModel: process.env.DEFAULT_MODEL ?? 'fake-a',
    fallbackModels: (process.env.FALLBACK_MODELS ?? 'fake-b')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
    requestDeadlineMs: positiveInt('REQUEST_DEADLINE_MS', 60_000),
    providerTimeoutMs: positiveInt('PROVIDER_TIMEOUT_MS', 40_000),
    defaultMaxTokens: positiveInt('DEFAULT_MAX_TOKENS', 768),
    queueLimit: positiveInt('QUEUE_LIMIT', 20),
    queueWaitMs: positiveInt('QUEUE_WAIT_MS', 10_000),
    slotExpiryMarginMs: positiveInt('SLOT_EXPIRY_MARGIN_MS', 30_000),
    breakerOpenMs: positiveInt('BREAKER_OPEN_MS', 20_000),
    outageShare: share('OUTAGE_SHARE', 0.1),
    embeddingUrl: (process.env.EMBEDDING_URL ?? '').replace(/\/+$/, ''),
    embeddingModel: process.env.EMBEDDING_MODEL || 'nomic-embed-text',
  };
  if (config.providerTimeoutMs >= config.requestDeadlineMs) {
    throw new Error('PROVIDER_TIMEOUT_MS must be lower than REQUEST_DEADLINE_MS, to leave time for another model');
  }
  return config;
}
