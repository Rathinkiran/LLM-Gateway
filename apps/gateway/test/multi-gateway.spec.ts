import { buildFakeProvider } from 'fake-provider';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { maxCostOf } from '../src/limits/cost.js';
import { ADMIN_KEY, createTestStores } from './helpers.js';

const GATEWAYS = 3;
const PRICES = { inputPrice: '0.05', outputPrice: '0.20' };

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

interface Result {
  status: number;
  code?: string;
  tokens: number;
  ms: number;
}

/** Three separate gateway processes share one Redis and one PostgreSQL. Needs `pnpm build` first. */
describe('three gateways', () => {
  const fake = buildFakeProvider('fake-a');
  const gateways: { url: string; process: ChildProcess }[] = [];
  let stores: Awaited<ReturnType<typeof createTestStores>>;

  beforeAll(async () => {
    stores = await createTestStores(15);
    const fakeUrl = await fake.listen({ port: 0, host: '127.0.0.1' });
    await stores.db.query(`UPDATE models SET base_url = $1 WHERE provider = 'fake'`, [fakeUrl]);
    await Promise.all(
      Array.from({ length: GATEWAYS }, async () => {
        const port = await freePort();
        const child = spawn(process.execPath, ['dist/main.js'], {
          env: {
            PATH: process.env.PATH,
            DATABASE_URL: stores.databaseUrl,
            REDIS_URL: stores.redisUrl,
            ADMIN_API_KEY: ADMIN_KEY,
            PORT: String(port),
            PROVIDER_TIMEOUT_MS: '2000',
            SLOT_EXPIRY_MARGIN_MS: '500',
            QUEUE_WAIT_MS: '1000',
            QUEUE_LIMIT: '20',
          },
          stdio: ['ignore', 'ignore', 'inherit'],
        });
        const url = `http://127.0.0.1:${port}`;
        gateways.push({ url, process: child });
        for (let i = 0; i < 100; i++) {
          if (child.exitCode !== null) throw new Error(`Gateway exited with code ${child.exitCode}`);
          if ((await fetch(`${url}/health/ready`).catch(() => null))?.ok) return;
          await sleep(100);
        }
        throw new Error('Gateway did not start');
      }),
    );
  });

  afterAll(async () => {
    for (const { process: child } of gateways) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
    await fake.close();
    await stores?.destroy();
  });

  beforeEach(async () => {
    await fake.inject({ method: 'POST', url: '/control/reset' });
    await setSlots(1000);
  });

  const setSlots = (slots: number) =>
    stores.db.query(`UPDATE models SET max_slots = $1 WHERE name = 'fake-a'`, [slots]);
  const control = (payload: object) => fake.inject({ method: 'POST', url: '/control', payload });
  const peak = async () => (await fake.inject('/control')).json().peakActive;
  const active = async () => (await fake.inject('/control')).json().active;

  async function newApp(limits: object): Promise<{ id: string; key: string }> {
    const post = async (path: string, body: object) => {
      const res = await fetch(`${gateways[0].url}/admin/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}` },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      return res.json() as Promise<any>;
    };
    const { id } = await post('apps', {
      name: 'race',
      requests_per_min: 1_000_000,
      tokens_per_min: 1_000_000_000,
      monthly_budget: 1000,
      ...limits,
    });
    return { id, key: (await post(`apps/${id}/keys`, {})).key };
  }

  const request = (maxTokens: number) => ({
    model: 'fake-a',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: maxTokens,
  });

  async function send(gateway: number, key: string, maxTokens = 10): Promise<Result> {
    const start = performance.now();
    const res = await fetch(`${gateways[gateway].url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(request(maxTokens)),
    });
    const body = (await res.json()) as any;
    return {
      status: res.status,
      code: body.error?.code,
      tokens: body.usage?.total_tokens ?? 0,
      ms: performance.now() - start,
    };
  }

  /** Sends all requests at once, spread evenly over the gateways. */
  async function burst(count: number, key: string, maxTokens?: number) {
    const start = performance.now();
    const results = await Promise.all(Array.from({ length: count }, (_, i) => send(i % GATEWAYS, key, maxTokens)));
    return { results, minutes: (performance.now() - start) / 60_000 };
  }
  const countCode = (results: Result[], code: string) => results.filter((r) => r.code === code).length;
  const succeeded = (results: Result[]) => results.filter((r) => r.status === 200);

  it('share one request limit', async () => {
    const limit = 100;
    const { key } = await newApp({ requests_per_min: limit });
    const { results, minutes } = await burst(300, key);
    const allowed = succeeded(results).length;
    console.log(`request limit ${limit}: sent 300, allowed ${allowed}`);
    expect(allowed).toBeGreaterThanOrEqual(limit);
    expect(allowed).toBeLessThanOrEqual(limit + Math.ceil(limit * minutes));
    expect(allowed + countCode(results, 'requests_per_min_exceeded')).toBe(300);
  });

  it('share one token limit', async () => {
    const limit = 50_000;
    await control({ completionTokens: 5000, delayMs: 50 });
    const { key } = await newApp({ tokens_per_min: limit });
    const { results, minutes } = await burst(120, key, 1000);
    const used = results.reduce((sum, r) => sum + r.tokens, 0);
    console.log(`token limit ${limit}: used ${used} in ${succeeded(results).length} of 120 requests`);
    expect(used).toBeLessThanOrEqual(limit + Math.ceil(limit * minutes));
    expect(used).toBeGreaterThan(limit * 0.6);
    expect(succeeded(results).length + countCode(results, 'tokens_per_min_exceeded')).toBe(120);
  });

  it('never overspend a budget', async () => {
    const affordable = 10;
    const maxTokens = 4000;
    const maxNano = maxCostOf(PRICES, request(maxTokens)).nanoUsd;
    const budgetNano = affordable * maxNano;
    await control({ completionTokens: 10_000, delayMs: 50 });
    const { id, key } = await newApp({ monthly_budget: budgetNano / 1e9 });
    const { results } = await burst(90, key, maxTokens);

    const month = new Date().toISOString().slice(0, 7);
    const spent = Number(await stores.redis.get(`budget:{${id}}:${month}`));
    console.log(`budget ${budgetNano}: spent ${spent} nano-USD in ${succeeded(results).length} of 90 requests`);
    expect(succeeded(results)).toHaveLength(affordable);
    expect(countCode(results, 'budget_exceeded')).toBe(90 - affordable);
    expect(spent).toBeLessThanOrEqual(budgetNano);

    // The log is written in the background.
    await expect
      .poll(async () => {
        const [row] = await stores.db.query(
          'SELECT count(*)::int AS n, round(sum(estimated_cost) * 1e9)::int AS nano FROM requests WHERE app_id = $1',
          [id],
        );
        return row;
      })
      .toEqual({ n: affordable, nano: spent });
  });

  it('never use more slots than a model has', async () => {
    await setSlots(5);
    await control({ delayMs: 200 });
    const { key } = await newApp({});
    const { results } = await burst(15, key);
    expect(succeeded(results)).toHaveLength(15);
    expect(await peak()).toBe(5);
  });

  it('refuse quickly when the queue is full, and after waiting too long', async () => {
    await setSlots(5);
    await control({ delayMs: 800 });
    const { id, key } = await newApp({});
    const { results } = await burst(40, key);
    const full = results.filter((r) => r.code === 'queue_full');
    const late = results.filter((r) => r.code === 'queue_timeout');
    console.log(`5 slots, queue of 20, 40 sent: ${succeeded(results).length} ok, ${full.length} full, ${late.length} late`);
    expect(full).toHaveLength(15);
    expect(late.length).toBeGreaterThan(0);
    expect(succeeded(results).length + full.length + late.length).toBe(40);
    expect(Math.max(...full.map((r) => r.ms))).toBeLessThan(500);
    expect(Math.min(...late.map((r) => r.ms))).toBeGreaterThanOrEqual(1000);
    expect(await peak()).toBe(5);

    // Refused requests are logged without attempts.
    await expect
      .poll(() =>
        stores.db.query(
          `SELECT count(*)::int AS n FROM requests r WHERE app_id = $1 AND error_type LIKE 'queue_%'
           AND NOT EXISTS (SELECT 1 FROM attempts WHERE request_id = r.id)`,
          [id],
        ),
      )
      .toEqual([{ n: full.length + late.length }]);
  });

  // Last, because it kills a gateway.
  it('recover the slot of a crashed gateway', async () => {
    await setSlots(1);
    const { key } = await newApp({});
    await control({ rateTimeout: 1 });
    const lost = send(2, key).catch(() => 'connection lost');
    await expect.poll(active).toBe(1);
    const crashedAt = performance.now();
    gateways[2].process.kill('SIGKILL');
    expect(await lost).toBe('connection lost');
    await control({ rateTimeout: 0 });

    expect((await send(0, key)).code).toBe('queue_timeout');
    await expect.poll(async () => (await send(1, key)).status, { timeout: 5000 }).toBe(200);
    const seconds = (performance.now() - crashedAt) / 1000;
    console.log(`slot recovered ${seconds.toFixed(1)} s after the crash`);
    expect(seconds).toBeLessThan(4);
  }, 10_000);
});
