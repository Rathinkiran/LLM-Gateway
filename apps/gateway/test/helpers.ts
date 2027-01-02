import 'reflect-metadata';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import type { Config } from '../src/config.js';
import { databaseOptions } from '../src/db/options.js';
import { USAGE_QUEUE } from '../src/usage/usage.service.js';

export const ADMIN_KEY = 'test-admin-key';

/**
 * Creates a temporary PostgreSQL database, and uses a Redis database number the gateway does not.
 * Each test file needs its own number, because the files run at the same time.
 */
export async function createTestStores(redisDb: number) {
  const { DATABASE_URL: serverUrl, REDIS_URL } = process.env;
  if (!serverUrl || !REDIS_URL) throw new Error('Set DATABASE_URL and REDIS_URL to run these tests');

  const name = `gateway_test_${randomUUID().replaceAll('-', '')}`;
  const onServer = async (sql: string) => {
    const client = new Client({ connectionString: serverUrl });
    await client.connect();
    await client.query(sql).finally(() => client.end());
  };
  const databaseUrl = new URL(serverUrl);
  databaseUrl.pathname = `/${name}`;
  const redisUrl = new URL(REDIS_URL);
  redisUrl.pathname = `/${redisDb}`;

  await onServer(`CREATE DATABASE ${name}`);
  const db = await new DataSource(databaseOptions(databaseUrl.href)).initialize();
  await db.runMigrations();
  const redis = new Redis(redisUrl.href);
  const queue = new Queue(USAGE_QUEUE, { connection: { url: redisUrl.href } });
  // A test run that was stopped early can leave jobs for a database that no longer exists.
  await queue.obliterate({ force: true });

  return {
    databaseUrl: databaseUrl.href,
    redisUrl: redisUrl.href,
    db,
    redis,
    /** Waits until every queued log is in PostgreSQL. */
    async logsSaved() {
      for (let i = 0; i < 400; i++) {
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'prioritized');
        if (Object.values(counts).every((count) => count === 0)) return;
        await sleep(25);
      }
      throw new Error('Logs were not saved in time');
    },
    async destroy() {
      await queue.obliterate({ force: true });
      await queue.close();
      const ids = await db.query('SELECT id FROM apps UNION ALL SELECT id FROM models');
      for (const { id } of ids) {
        await clearKeys(redis, `*{${id}*`);
      }
      await clearKeys(redis, 'cache:*');
      await clearKeys(redis, 'flight:*');
      redis.disconnect();
      await db.destroy();
      await onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}

export async function clearKeys(redis: Redis, pattern: string): Promise<void> {
  const keys = await redis.keys(pattern);
  if (keys.length) await redis.del(...keys);
}

/** Settings with short waits, so failures show up quickly. */
export const testConfig = (stores: { databaseUrl: string; redisUrl: string }): Config => ({
  databaseUrl: stores.databaseUrl,
  redisUrl: stores.redisUrl,
  adminApiKey: ADMIN_KEY,
  listenHost: '127.0.0.1',
  port: 0,
  metricsPort: 0,
  defaultModel: 'fake-a',
  fallbackModels: ['fake-b'],
  requestDeadlineMs: 1500,
  providerTimeoutMs: 300,
  defaultMaxTokens: 500,
  queueLimit: 5,
  queueWaitMs: 200,
  slotExpiryMarginMs: 500,
  // Longer than the longest retry delay, or a retry could already be the test call.
  breakerOpenMs: 700,
  outageShare: 0.1,
  embeddingUrl: '',
  embeddingModel: 'fake-embed',
});
