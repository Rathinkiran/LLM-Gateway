import 'reflect-metadata';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { databaseOptions } from '../src/db/options.js';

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

  return {
    databaseUrl: databaseUrl.href,
    redisUrl: redisUrl.href,
    db,
    redis,
    async destroy() {
      const ids = await db.query('SELECT id FROM apps UNION ALL SELECT id FROM models');
      for (const { id } of ids) {
        const keys = await redis.keys(`*{${id}}*`);
        if (keys.length) await redis.del(...keys);
      }
      redis.disconnect();
      await db.destroy();
      await onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}
