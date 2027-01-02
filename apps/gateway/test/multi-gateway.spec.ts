import { buildFakeProvider } from 'fake-provider';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { maxCostOf } from '../src/limits/cost.js';
import { ADMIN_KEY, clearKeys, createTestStores } from './helpers.js';

const GATEWAYS = 3;
const PRICES = { inputPrice: '0.05', outputPrice: '0.20' };

let nextPort = 20_000 + Math.floor(Math.random() * 9_000);

/**
 * Finds a port for a gateway that starts a moment later. Port 0 is not safe here: the system could give
 * the same port to another test file first. It never gives out ports in the 20,000s by itself.
 */
async function freePort(): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const port = nextPort++;
    const server = createServer().listen(port, '127.0.0.1');
    const free = await once(server, 'listening').then(() => true, () => false);
    if (!free) continue;
    server.close();
    await once(server, 'close');
    return port;
  }
  throw new Error('No free port');
}

interface Result {
  status: number;
  code?: string;
  model?: string;
  tokens: number;
  ms: number;
}

/** Three separate gateway processes share one Redis and one PostgreSQL. Needs `pnpm build` first. */
describe('three gateways', () => {
  const fake = buildFakeProvider('fake-a');
  const fakeB = buildFakeProvider('fake-b');
  const gateways: { url: string; process: ChildProcess }[] = [];
  let stores: Awaited<ReturnType<typeof createTestStores>>;

  async function restart(index: number): Promise<void> {
    const port = await freePort();
    const child = spawn(process.execPath, ['dist/main.js'], {
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: stores.databaseUrl,
        REDIS_URL: stores.redisUrl,
        ADMIN_API_KEY: ADMIN_KEY,
        PORT: String(port),
        METRICS_PORT: String(await freePort()),
        PROVIDER_TIMEOUT_MS: '2000',
        REQUEST_DEADLINE_MS: '2500',
        SLOT_EXPIRY_MARGIN_MS: '500',
        QUEUE_WAIT_MS: '1000',
        QUEUE_LIMIT: '20',
        BREAKER_OPEN_MS: '1000',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    const url = `http://127.0.0.1:${port}`;
    gateways[index] = { url, process: child };
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(`Gateway exited with code ${child.exitCode}`);
      if ((await fetch(`${url}/health/ready`).catch(() => null))?.ok) return;
      await sleep(100);
    }
    throw new Error('Gateway did not start');
  }

  beforeAll(async () => {
    stores = await createTestStores(15);
    const fakeUrl = await fake.listen({ port: 0, host: '127.0.0.1' });
    await stores.db.query(`UPDATE models SET base_urls = ARRAY[$1::text] WHERE name = 'fake-a'`, [fakeUrl]);
    const fakeBUrl = await fakeB.listen({ port: 0, host: '127.0.0.1' });
    await stores.db.query(`UPDATE models SET base_urls = ARRAY[$1::text] WHERE name = 'fake-b'`, [fakeBUrl]);
    await Promise.all(Array.from({ length: GATEWAYS }, (_, i) => restart(i)));
  });

  afterAll(async () => {
    for (const { process: child } of gateways) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
    }
    await Promise.all([fake.close(), fakeB.close()]);
    await stores?.destroy();
  });

  beforeEach(async () => {
    await fake.inject({ method: 'POST', url: '/control/reset' });
    await clearKeys(stores.redis, 'breaker:*');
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

  const request = (maxTokens: number, model = 'fake-a') => ({
    model,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: maxTokens,
  });

  async function send(gateway: number, key: string, maxTokens = 10, model?: string): Promise<Result> {
    const start = performance.now();
    const res = await fetch(`${gateways[gateway].url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(request(maxTokens, model)),
    });
    const body = (await res.json()) as any;
    return {
      status: res.status,
      code: body.error?.code,
      model: body.model,
      tokens: body.usage?.total_tokens ?? 0,
      ms: performance.now() - start,
    };
  }

  /** Sends all requests at once, spread evenly over the gateways. */
  async function burst(count: number, key: string, maxTokens?: number, model?: string) {
    const start = performance.now();
    const results = await Promise.all(Array.from({ length: count }, (_, i) => send(i % GATEWAYS, key, maxTokens, model)));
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
          `SELECT (count(*) FILTER (WHERE status = 'success'))::int AS ok,
                  (count(*) FILTER (WHERE error_type = 'budget_exceeded'))::int AS refused,
                  round(sum(estimated_cost) * 1e9)::int AS nano
           FROM requests WHERE app_id = $1`,
          [id],
        );
        return row;
      })
      .toEqual({ ok: affordable, refused: 90 - affordable, nano: spent });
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

  it('never overspend a budget when calls time out and fall back', async () => {
    const maxTokens = 4000;
    const costA = maxCostOf(PRICES, request(maxTokens, 'auto')).nanoUsd;
    const budgetNano = 20 * costA;
    await control({ rateTimeout: 1 });
    const { id, key } = await newApp({ monthly_budget: budgetNano / 1e9 });
    const { results } = await burst(60, key, maxTokens, 'auto');
    const month = new Date().toISOString().slice(0, 7);
    const spent = Number(await stores.redis.get(`budget:{${id}}:${month}`));
    console.log(`budget ${budgetNano}: spent ${spent} with timeouts, ${succeeded(results).length} of 60 answered`);
    expect(spent).toBeLessThanOrEqual(budgetNano);
    // Every started call to fake-a timed out, so each one costs its full reservation.
    expect(spent).toBeGreaterThanOrEqual((await fake.inject('/control')).json().calls * costA);
    expect(countCode(results, 'budget_exceeded')).toBeGreaterThan(0);
    await expect
      .poll(async () => {
        const [row] = await stores.db.query(
          `SELECT count(*)::int AS n, round(sum(estimated_cost) * 1e9)::int AS nano FROM requests WHERE app_id = $1`,
          [id],
        );
        return row;
      })
      .toEqual({ n: 60, nano: spent });
  });

  it('share one breaker, and send one test call between them', async () => {
    await control({ rate500: 1 });
    const { key } = await newApp({});
    const during = await burst(30, key, 10, 'auto');
    expect(during.results.every((r) => r.model === 'fake-b')).toBe(true);
    const calls = async () => (await fake.inject('/control')).json().calls;
    const beforePause = await calls();
    expect(succeeded((await burst(30, key, 10, 'auto')).results)).toHaveLength(30);
    expect(await calls()).toBe(beforePause);

    await sleep(1050);
    await control({ rate500: 0, delayMs: 200 });
    const { results } = await burst(60, key, 10, 'auto');
    const testCalls = (await calls()) - beforePause;
    console.log(`breaker: ${beforePause} calls before the pause, 0 during it, ${testCalls} test call from 60 requests`);
    expect(testCalls).toBe(1);
    expect(succeeded(results)).toHaveLength(60);
    await control({ delayMs: 0 });
    expect((await burst(30, key, 10, 'auto')).results.every((r) => r.model === 'fake-a')).toBe(true);
  });

  /** Sends the same request to every gateway in turn, with caching on. */
  async function sendSame(count: number, key: string, content: string, gatewayCount = GATEWAYS) {
    return Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const res = await fetch(`${gateways[i % gatewayCount].url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: 'fake-a', temperature: 0, messages: [{ role: 'user', content }] }),
        });
        return { status: res.status, cache: res.headers.get('x-gateway-cache'), code: ((await res.json()) as any).error?.code };
      }),
    );
  }

  it('ask the model once for 500 identical requests', async () => {
    await control({ delayMs: 300 });
    const { key } = await newApp({});
    const results = await sendSame(500, key, 'same question');
    const calls = (await fake.inject('/control')).json().calls;
    console.log(`cache burst: 500 identical requests, ${calls} model call`);
    expect(results.filter((r) => r.status !== 200)).toEqual([]);
    expect(calls).toBe(1);
    expect(results.filter((r) => r.cache === 'hit')).toHaveLength(499);
  });

  it('let a waiting request take over when the gateway asking the model crashes', async () => {
    const { key } = await newApp({});
    await control({ rateTimeout: 1 });
    const lost = fetch(`${gateways[2].url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'fake-a', temperature: 0, messages: [{ role: 'user', content: 'crash' }] }),
    }).catch(() => 'connection lost');
    await expect.poll(active).toBe(1);
    await control({ rateTimeout: 0 });
    gateways[2].process.kill('SIGKILL');
    expect(await lost).toBe('connection lost');
    // Its lock expires after 3 seconds, which is longer than the 2.5-second deadline here.
    const waited = await sendSame(10, key, 'crash', 2);
    expect(waited.every((r) => r.status === 200 || r.code === 'deadline_exceeded')).toBe(true);
    expect((await sendSame(10, key, 'crash', 2)).every((r) => r.status === 200)).toBe(true);
    expect((await fake.inject('/control')).json().calls).toBe(2);
    await restart(2);
  }, 15_000);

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
