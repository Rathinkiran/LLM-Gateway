import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { buildFakeProvider } from 'fake-provider';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { RedisService } from '../src/redis.js';
import { UsageService } from '../src/usage/usage.service.js';
import { ADMIN_KEY, createTestStores } from './helpers.js';

const SECRET = 'my order 4417 is late';
const messages = [{ role: 'user', content: SECRET }];

describe('gateway', () => {
  const fake = buildFakeProvider('fake-a');
  let app: NestFastifyApplication;
  let db: DataSource;
  let stores: Awaited<ReturnType<typeof createTestStores>>;
  let main: { id: string; key: string };

  beforeAll(async () => {
    stores = await createTestStores(14);
    db = stores.db;
    const fakeUrl = await fake.listen({ port: 0, host: '127.0.0.1' });
    await db.query(`UPDATE models SET base_url = $1 WHERE provider = 'fake'`, [fakeUrl]);
    app = await createApp({
      databaseUrl: stores.databaseUrl,
      redisUrl: stores.redisUrl,
      adminApiKey: ADMIN_KEY,
      port: 0,
      defaultModel: 'fake-a',
      providerTimeoutMs: 300,
      defaultMaxTokens: 500,
      queueLimit: 5,
      queueWaitMs: 200,
      slotExpiryMarginMs: 500,
    });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    main = await newApp({ requests_per_min: 10_000, tokens_per_min: 10_000_000, monthly_budget: 100 });
  });

  afterAll(async () => {
    await app?.close();
    await fake.close();
    await stores?.destroy();
  });

  beforeEach(async () => {
    await fake.inject({ method: 'POST', url: '/control/reset' });
    // Finish the previous test's background writes first, or they would land in this one.
    await app.get(UsageService).flush();
    await db.query('TRUNCATE requests, attempts');
  });

  const control = (payload: object) => fake.inject({ method: 'POST', url: '/control', payload });
  const chat = (payload: object | string, key = main.key) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      payload,
    });
  const admin = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: object) =>
    app.inject({ method, url: `/admin/${path}`, headers: { authorization: `Bearer ${ADMIN_KEY}` }, payload });
  const newApp = async (limits: object) => {
    const created = await admin('POST', 'apps', { name: 'test', ...limits });
    expect(created.statusCode).toBe(201);
    const { id } = created.json();
    const key = (await admin('POST', `apps/${id}/keys`, {})).json();
    return { id, key: key.key as string, keyId: key.id as string };
  };
  const spentNano = async (id: string) =>
    Number(await stores.redis.get(`budget:{${id}}:${new Date().toISOString().slice(0, 7)}`));
  const rows = async () => {
    await app.get(UsageService).flush();
    return db.query(`
      SELECT r.*, a.status AS attempt_status, a.error_type AS attempt_error, a.attempt_no
      FROM requests r LEFT JOIN attempts a ON a.request_id = r.id`);
  };

  it('answers and saves the request and attempt', async () => {
    const res = await chat({ model: 'fake-a', messages });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-gateway-model']).toBe('fake-a');
    expect(res.json().choices[0].message.content).toBe('Fake answer from fake-a');

    const [row, ...others] = await rows();
    expect(others).toHaveLength(0);
    expect(row).toMatchObject({
      id: res.headers['x-request-id'],
      app_id: main.id,
      status: 'success',
      attempt_status: 'success',
      attempt_no: 1,
      route_reason: 'named by app',
      input_tokens: res.json().usage.prompt_tokens,
    });
    expect(Number(row.estimated_cost)).toBeGreaterThan(0);
  });

  it('never stores the prompt text', async () => {
    await chat({ model: 'fake-a', messages });
    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(JSON.stringify(saved)).not.toContain('4417');
  });

  it('sends "auto" to the default model', async () => {
    const res = await chat({ model: 'auto', messages });
    expect(res.headers['x-gateway-model']).toBe('fake-a');
    expect((await rows())[0].route_reason).toBe('auto: default model');
  });

  it.each([
    [{ rate429: 1, retryAfterSeconds: 7 }, 429, 'rate_limited'],
    [{ rate500: 1 }, 502, 'server_error'],
    [{ rateTimeout: 1 }, 504, 'timeout'],
    [{ down: true }, 502, 'connection'],
  ])('reports and saves the failure %j', async (behaviour, status, errorType) => {
    await control(behaviour);
    const res = await chat({ model: 'fake-a', messages });
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(`model_${errorType}`);
    if (status === 429) expect(res.headers['retry-after']).toBe('7');
    expect((await rows())[0]).toMatchObject({
      id: res.headers['x-request-id'],
      status: 'error',
      error_type: errorType,
      attempt_error: errorType,
      final_model_id: null,
    });
  });

  it.each([
    ['invalid JSON', '{"model":', 400],
    ['no messages', { model: 'fake-a' }, 400],
    ['streaming', { model: 'fake-a', messages, stream: true }, 400],
    ['negative max_tokens', { model: 'fake-a', messages, max_tokens: -5 }, 400],
    ['negative max_completion_tokens', { model: 'fake-a', messages, max_completion_tokens: -5 }, 400],
    ['several answers', { model: 'fake-a', messages, n: 2 }, 400],
    ['unknown model', { model: 'nope', messages }, 404],
  ])('rejects %s without calling a model', async (_name, payload, status) => {
    const res = await chat(payload);
    expect(res.statusCode).toBe(status);
    expect(res.json().error.type).toBe('invalid_request_error');
    expect((await fake.inject('/control')).json().calls).toBe(0);
  });

  it('still answers when the log cannot be saved', async () => {
    const broken = vi
      .spyOn(app.get(DataSource), 'transaction')
      .mockRejectedValueOnce(new Error('database is down'));
    const res = await chat({ model: 'fake-a', messages });
    expect(res.statusCode).toBe(200);
    expect(await rows()).toHaveLength(0);
    expect(broken).toHaveBeenCalledOnce();
    broken.mockRestore();
  });

  describe('API keys', () => {
    it('refuses missing, wrong, expired and revoked keys', async () => {
      const { id, key, keyId } = await newApp({});
      const refused = async (value: string) => {
        const res = await chat({ model: 'fake-a', messages }, value);
        expect(res.statusCode).toBe(401);
        expect(res.json().error.code).toBe('invalid_api_key');
      };
      await refused('');
      await refused('gw_live_wrong');
      await refused(ADMIN_KEY);

      const expired = (await admin('POST', `apps/${id}/keys`, { expires_at: '2020-01-01' })).json();
      await refused(expired.key);

      expect((await chat({ model: 'fake-a', messages }, key)).statusCode).toBe(200);
      expect((await admin('DELETE', `apps/${id}/keys/${keyId}`)).statusCode).toBe(204);
      await refused(key);
    });

    it('stores only a hash of the key', async () => {
      const { key } = await newApp({});
      const saved = JSON.stringify(await db.query('SELECT * FROM api_keys'));
      expect(saved).toContain(key.slice(0, 12));
      expect(saved).not.toContain(key.slice(8));
    });
  });

  describe('admin', () => {
    it('needs the admin key, not an app key', async () => {
      for (const authorization of ['', 'Bearer wrong', `Bearer ${main.key}`]) {
        const res = await app.inject({ method: 'POST', url: '/admin/apps', headers: { authorization }, payload: {} });
        expect(res.statusCode).toBe(401);
      }
    });

    it.each([
      [{}],
      [{ name: 'x', requests_per_min: 0 }],
      [{ name: 'x', tokens_per_min: 1.5 }],
      [{ name: 'x', monthly_budget: -1 }],
      [{ name: 'x', monthly_budjet: 5 }],
    ])('rejects the bad app %j', async (payload) => {
      expect((await admin('POST', 'apps', payload)).statusCode).toBe(400);
    });

    it('rejects bad and unknown IDs', async () => {
      expect((await admin('POST', 'apps/nope/keys', {})).statusCode).toBe(400);
      expect((await admin('POST', 'apps/00000000-0000-4000-8000-000000000000/keys', {})).statusCode).toBe(404);
    });

    it('turns a model off and on', async () => {
      const model = (await admin('GET', 'models')).json().find((m: { name: string }) => m.name === 'fake-a');
      await admin('PATCH', `models/${model.id}`, { enabled: false });
      expect((await chat({ model: 'fake-a', messages })).statusCode).toBe(404);
      await admin('PATCH', `models/${model.id}`, { enabled: true });
      expect((await chat({ model: 'fake-a', messages })).statusCode).toBe(200);
    });

    it('reports usage', async () => {
      await chat({ model: 'fake-a', messages });
      await control({ rate500: 1 });
      await chat({ model: 'fake-a', messages });
      const saved = await rows();
      const usage = (await admin('GET', 'usage?days=1')).json();
      expect(usage).toHaveLength(2);
      expect(usage[0]).toMatchObject({ app: 'test', model: 'fake-a', requests: 1, errors: 0 });
      expect(usage[1]).toMatchObject({ app: 'test', model: null, requests: 1, errors: 1 });
      expect(usage[0].estimated_cost).toBeCloseTo(Number(saved.find((r: any) => r.status === 'success').estimated_cost), 9);
    });
  });

  describe('limits', () => {
    it('stops at the request limit and says when to retry', async () => {
      const { key } = await newApp({ requests_per_min: 2 });
      expect((await chat({ model: 'fake-a', messages }, key)).statusCode).toBe(200);
      expect((await chat({ model: 'fake-a', messages }, key)).statusCode).toBe(200);
      const res = await chat({ model: 'fake-a', messages }, key);
      expect(res.statusCode).toBe(429);
      expect(res.json().error.code).toBe('requests_per_min_exceeded');
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(29);
      expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(30);
    });

    it('refunds unused tokens', async () => {
      // Each request reserves over 500 tokens and uses about 14, so only refunds let all five through.
      const { key } = await newApp({ tokens_per_min: 1000 });
      for (let i = 0; i < 5; i++) expect((await chat({ model: 'fake-a', messages }, key)).statusCode).toBe(200);
    });

    it('rejects a request that could never fit', async () => {
      const { key } = await newApp({ tokens_per_min: 1000 });
      const res = await chat({ model: 'fake-a', messages, max_tokens: 5000 }, key);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('request_too_large');
    });

    it('refuses to go over budget', async () => {
      const { key } = await newApp({ monthly_budget: 0.00001 });
      const res = await chat({ model: 'fake-a', messages }, key);
      expect(res.statusCode).toBe(429);
      expect(res.json().error.code).toBe('budget_exceeded');
    });

    it('charges the saved cost, and nothing for failures', async () => {
      const { id, key } = await newApp({});
      await chat({ model: 'fake-a', messages }, key);
      const cost = Math.round(Number((await rows())[0].estimated_cost) * 1e9);
      expect(cost).toBeGreaterThan(0);
      expect(await spentNano(id)).toBe(cost);
      await control({ rate500: 1 });
      await chat({ model: 'fake-a', messages }, key);
      expect(await spentNano(id)).toBe(cost);
    });

    it('charges the full reservation when the model reports no usage', async () => {
      const { id, key } = await newApp({});
      await control({ omitUsage: true });
      expect((await chat({ model: 'fake-a', messages }, key)).statusCode).toBe(200);
      expect(await spentNano(id)).toBeGreaterThan(500 * 200);
    });

    it('charges the full reservation when the model times out', async () => {
      const { id, key } = await newApp({});
      await control({ rateTimeout: 1 });
      expect((await chat({ model: 'fake-a', messages }, key)).statusCode).toBe(504);
      const spent = await spentNano(id);
      expect(spent).toBeGreaterThan(500 * 200);
      expect(Math.round(Number((await rows())[0].estimated_cost) * 1e9)).toBe(spent);
    });

    it('caps replies that set no max_tokens', async () => {
      await control({ completionTokens: 5000 });
      expect((await chat({ model: 'fake-a', messages })).json().usage.completion_tokens).toBe(500);
    });

    it('returns 503 when Redis cannot be used', async () => {
      const down = vi.spyOn(app.get(RedisService), 'run').mockRejectedValue(new Error('redis is down'));
      const res = await chat({ model: 'fake-a', messages });
      down.mockRestore();
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('limits_unavailable');
      expect((await fake.inject('/control')).json().calls).toBe(0);
    });
  });
});
