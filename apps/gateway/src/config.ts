export interface Config {
  databaseUrl: string;
  port: number;
  defaultModel: string;
  providerTimeoutMs: number;
}

/** Injection token for Config. */
export const CONFIG = Symbol('CONFIG');

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive whole number`);
  return value;
}

export function loadConfig(): Config {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set. Copy .env.example to .env first.');
  return {
    databaseUrl,
    port: positiveInt('PORT', 3000),
    defaultModel: process.env.DEFAULT_MODEL ?? 'fake-a',
    providerTimeoutMs: positiveInt('PROVIDER_TIMEOUT_MS', 60_000),
  };
}
