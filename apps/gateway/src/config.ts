export interface Config {
  databaseUrl: string;
  redisUrl: string;
  adminApiKey: string;
  port: number;
  defaultModel: string;
  providerTimeoutMs: number;
  /** Reply limit for requests that do not set max_tokens. */
  defaultMaxTokens: number;
  /** How many requests may wait for a slot, per model. */
  queueLimit: number;
  queueWaitMs: number;
  /** A slot expires this long after the model call must have timed out, in case its gateway crashed. */
  slotExpiryMarginMs: number;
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

export function loadConfig(): Config {
  return {
    databaseUrl: required('DATABASE_URL'),
    redisUrl: required('REDIS_URL'),
    adminApiKey: required('ADMIN_API_KEY'),
    port: positiveInt('PORT', 3000),
    defaultModel: process.env.DEFAULT_MODEL ?? 'fake-a',
    providerTimeoutMs: positiveInt('PROVIDER_TIMEOUT_MS', 60_000),
    defaultMaxTokens: positiveInt('DEFAULT_MAX_TOKENS', 1024),
    queueLimit: positiveInt('QUEUE_LIMIT', 20),
    queueWaitMs: positiveInt('QUEUE_WAIT_MS', 10_000),
    slotExpiryMarginMs: positiveInt('SLOT_EXPIRY_MARGIN_MS', 30_000),
  };
}
