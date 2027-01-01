import { Redis } from 'ioredis';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';

/** Not used by the gateway (0) or by the tests (12 to 15). */
const REDIS_DB = 11;
/** Marks the Redis database as ours, so a run never clears somebody else's data. */
const OWNER_KEY = 'load-test:owner';
const ADMIN_KEY = 'load-test-admin-key';
const FAKE_MAIN = new URL('../../fake-provider/dist/main.js', import.meta.url).pathname;
const DIST = new URL('../dist/', import.meta.url).pathname;

const children = new Set<ChildProcess>();
process.once('exit', () => children.forEach((child) => child.kill('SIGKILL')));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

function run(file: string, env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, [decodeURIComponent(file)], {
    env: { PATH: process.env.PATH, NODE_ENV: 'production', ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

async function waitFor(url: string, child: ChildProcess): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (child.exitCode !== null) throw new Error(`A server exited with code ${child.exitCode}. Run "pnpm build" first.`);
    if ((await fetch(url).catch(() => null))?.ok) return;
    await sleep(100);
  }
  throw new Error(`${url} did not start`);
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  if (await Promise.race([exited, sleep(10_000).then(() => null)])) return;
  child.kill('SIGKILL');
  await exited;
}

export type FakeName = 'fake-a' | 'fake-b';

/** Both fake models in one process of their own, so they do not share a CPU thread with the generator. */
export async function startFakes() {
  const ports = { 'fake-a': await freePort(), 'fake-b': await freePort() };
  const child = run(FAKE_MAIN, {
    FAKE_PROVIDER_PORT: String(ports['fake-a']),
    FAKE_PROVIDER_B_PORT: String(ports['fake-b']),
  });
  const url = (name: FakeName) => `http://127.0.0.1:${ports[name]}`;
  await waitFor(`${url('fake-b')}/control`, child);
  return {
    url,
    async control(name: FakeName, behaviour: object) {
      const res = await fetch(`${url(name)}/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(behaviour),
      });
      if (!res.ok) throw new Error(`Could not control ${name}: ${await res.text()}`);
    },
    reset: (name: FakeName) => fetch(`${url(name)}/control/reset`, { method: 'POST' }),
    state: async (name: FakeName) => (await (await fetch(`${url(name)}/control`)).json()) as any,
    stop: () => stop(child),
  };
}

export interface StackOptions {
  gateways?: number;
  /** Slots of each fake model. */
  slots?: number;
  /** Extra gateway settings. Everything else keeps its normal default. */
  env?: Record<string, string>;
}

/** Real gateway processes with their own database, so nothing in the development data is touched. */
export async function startStack({ gateways: count = 1, slots = 1000, env = {} }: StackOptions = {}) {
  const { DATABASE_URL, REDIS_URL } = process.env;
  if (!DATABASE_URL || !REDIS_URL) throw new Error('Set DATABASE_URL and REDIS_URL');
  const name = `gateway_load_${randomUUID().replaceAll('-', '')}`;
  const databaseUrl = new URL(DATABASE_URL);
  databaseUrl.pathname = `/${name}`;
  const redisUrl = new URL(REDIS_URL);
  redisUrl.pathname = `/${REDIS_DB}`;

  const onServer = async (sql: string) => {
    const client = new Client({ connectionString: DATABASE_URL });
    await client.connect();
    await client.query(sql).finally(() => client.end());
  };

  const redis = new Redis(redisUrl.href);
  if ((await redis.dbsize()) > 0 && !(await redis.exists(OWNER_KEY))) {
    redis.disconnect();
    throw new Error(`Redis database ${REDIS_DB} holds data that is not from a load test. Nothing was changed.`);
  }
  await redis.flushdb();
  await redis.set(OWNER_KEY, name);
  await onServer(`CREATE DATABASE ${name}`);

  const started: ChildProcess[] = [];
  let fakes: Awaited<ReturnType<typeof startFakes>> | undefined;
  let db: Client | undefined;
  const stopAll = async () => {
    await Promise.all(started.map(stop));
    await fakes?.stop();
    await db?.end();
    await onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await redis.flushdb();
    redis.disconnect();
  };

  try {
    const migrate = run(`${DIST}db/migrate.js`, { DATABASE_URL: databaseUrl.href });
    const [code] = await once(migrate, 'exit');
    if (code !== 0) throw new Error('Migrations failed');
    db = new Client({ connectionString: databaseUrl.href });
    await db.connect();
    fakes = await startFakes();
    for (const model of ['fake-a', 'fake-b'] as const) {
      await db.query('UPDATE models SET base_urls = ARRAY[$1::text], max_slots = $2 WHERE name = $3', [
        fakes.url(model),
        slots,
        model,
      ]);
    }
    const urls = await Promise.all(
      Array.from({ length: count }, async () => {
        const port = await freePort();
        const child = run(`${DIST}main.js`, {
          DATABASE_URL: databaseUrl.href,
          REDIS_URL: redisUrl.href,
          ADMIN_API_KEY: ADMIN_KEY,
          PORT: String(port),
          METRICS_PORT: String(await freePort()),
          ...env,
        });
        started.push(child);
        await waitFor(`http://127.0.0.1:${port}/health/ready`, child);
        return `http://127.0.0.1:${port}`;
      }),
    );

    const admin = async (path: string, body: object) => {
      const res = await fetch(`${urls[0]}/admin/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}` },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Admin request failed: ${await res.text()}`);
      return (await res.json()) as any;
    };
    const database = db;
    return {
      urls,
      redis,
      db: database,
      fakes,
      stop: stopAll,
      /** An app with limits too high to matter, unless given. */
      async newApp(limits: object = {}): Promise<{ id: string; key: string }> {
        const { id } = await admin('apps', {
          name: 'load',
          requests_per_min: 1_000_000,
          tokens_per_min: 1_000_000_000,
          monthly_budget: 1000,
          ...limits,
        });
        return { id, key: (await admin(`apps/${id}/keys`, {})).key };
      },
      /** Logs are written in the background, so this waits for them. */
      async loggedRequests(appId: string, expected: number): Promise<number> {
        let found = 0;
        for (let i = 0; i < 100; i++) {
          const { rows } = await database.query('SELECT count(*)::int AS n FROM requests WHERE app_id = $1', [appId]);
          found = rows[0].n;
          if (found >= expected) break;
          await sleep(100);
        }
        return found;
      },
    };
  } catch (error) {
    await stopAll();
    throw error;
  }
}
