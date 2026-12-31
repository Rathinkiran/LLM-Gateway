import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { buildFakeProvider } from 'fake-provider';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACQUIRE } from '../src/admission/scripts.js';
import { createApp } from '../src/create-app.js';
import type { AppEntity } from '../src/db/entities.js';
import { LocalLimits } from '../src/limits/local-limits.js';
import { RedisService } from '../src/redis.js';
import { UsageService } from '../src/usage/usage.service.js';
import { ADMIN_KEY, clearKeys, createTestStores, testConfig } from './helpers.js';

const messages = [{ role: 'user', content: 'hi' }];

/** Uses real connections, because a disconnect cannot be tested without one. */
describe('reliability', () => {
  const fakes = { a: buildFakeProvider('fake-a'), b: buildFakeProvider('fake-b') };
  let stores: Awaited<ReturnType<typeof createTestStores>>;
  let app: NestFastifyApplication;
  let url: string;
  let fakeUrl: string;
  let main: { id: string; key: string };

  beforeAll(async () => {
    stores = await createTestStores(13);
    for (const [name, fake] of [['fake-a', fakes.a], ['fake-b', fakes.b]] as const) {
      const address = await fake.listen({ port: 0, host: '127.0.0.1' });
      if (name === 'fake-a') fakeUrl = address;
      await stores.db.query('UPDATE models SET base_urls = ARRAY[$1::text] WHERE name = $2', [address, name]);
    }
    app = await createApp(testConfig(stores));
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    main = await newApp({});
  });

  afterAll(async () => {
    await app?.close();
    await Promise.all([fakes.a.close(), fakes.b.close()]);
    await stores?.destroy();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const fake of [fakes.a, fakes.b]) await fake.inject({ method: 'POST', url: '/control/reset' });
    await app.get(UsageService).flush();
    await stores.logsSaved();
    await stores.db.query('TRUNCATE requests, attempts');
    await stores.db.query(`UPDATE models SET max_slots = 50, enabled = true, base_urls = ARRAY[$1::text] WHERE name = 'fake-a'`, [fakeUrl]);
    await clearKeys(stores.redis, 'breaker:*');
    await clearKeys(stores.redis, 'slots:*');
  });

  const control = (name: 'a' | 'b', payload: object) =>
    fakes[name].inject({ method: 'POST', url: '/control', payload });
  const stats = async (name: 'a' | 'b') => (await fakes[name].inject('/control')).json();

  async function newApp(limits: object): Promise<{ id: string; key: string }> {
    const post = async (path: string, body: object) => {
      const res = await fetch(`${url}/admin/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}` },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as any;
    };
    const { id } = await post('apps', {
      name: 'reliability',
      requests_per_min: 100_000,
      tokens_per_min: 100_000_000,
      monthly_budget: 100,
      ...limits,
    });
    return { id, key: (await post(`apps/${id}/keys`, {})).key };
  }

  const send = (body: object = {}, { key = main.key, signal }: { key?: string; signal?: AbortSignal } = {}) =>
    fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'auto', messages, ...body }),
      signal,
    });
  const by = (res: Response) => [res.status, res.headers.get('x-gateway-model'), res.headers.get('x-gateway-fallback')];
  const errorCode = async (res: Response) => ((await res.json()) as any).error.code;
  const events = (text: string) => text.split('\n\n').filter(Boolean).map((event) => event.replace(/^data: /, ''));
  const streamedText = (text: string) =>
    events(text)
      .filter((event) => event !== '[DONE]')
      .map((event) => JSON.parse(event).choices?.[0]?.delta?.content ?? '')
      .join('');

  async function saved() {
    await app.get(UsageService).flush();
    await stores.logsSaved();
    const requests = await stores.db.query('SELECT * FROM requests ORDER BY created_at');
    const attempts = await stores.db.query(`
      SELECT m.name AS model, a.status, a.error_type FROM attempts a JOIN models m ON m.id = a.model_id
      ORDER BY a.created_at, a.attempt_no`);
    return { requests, attempts };
  }
  const month = new Date().toISOString().slice(0, 7);
  const spentNano = async (id: string) => Number(await stores.redis.get(`budget:{${id}}:${month}`));
  const nano = (row: { estimated_cost: string }) => Math.round(Number(row.estimated_cost) * 1e9);

  describe('retries and fallback', () => {
    it('retries a server error once on the same model', async () => {
      await control('a', { failNext: 1 });
      expect(by(await send())).toEqual([200, 'fake-a', 'false']);
      expect((await saved()).attempts).toEqual([
        { model: 'fake-a', status: 'error', error_type: 'server_error' },
        { model: 'fake-a', status: 'success', error_type: null },
      ]);
    });

    it.each([
      ['server errors', { rate500: 1 }, 'server_error', 2],
      ['a lost connection', { down: true }, 'connection', 2],
      ['a timeout', { rateTimeout: 1 }, 'timeout', 1],
      ['a long Retry-After', { rate429: 1, retryAfterSeconds: 30 }, 'rate_limited', 1],
      ['a short Retry-After, after one more try', { rate429: 1, retryAfterSeconds: 0 }, 'rate_limited', 2],
    ])('falls back after %s', async (_name, behaviour, errorType, calls) => {
      await control('a', behaviour);
      expect(by(await send())).toEqual([200, 'fake-b', 'true']);
      expect((await stats('a')).calls).toBe(calls);
      const { requests, attempts } = await saved();
      expect(attempts).toHaveLength(calls + 1);
      expect(attempts.at(-1)).toEqual({ model: 'fake-b', status: 'success', error_type: null });
      expect(requests[0]).toMatchObject({
        status: 'success',
        route_reason: `score=0; fake-a failed: ${errorType}`,
      });
    });

    it('waits as long as a short Retry-After says', async () => {
      await control('a', { rate429: 1, retryAfterSeconds: 1 });
      const start = performance.now();
      const answer = send();
      await expect.poll(async () => (await stats('a')).calls).toBe(1);
      await control('a', { rate429: 0 });
      expect(by(await answer)).toEqual([200, 'fake-a', 'false']);
      expect(performance.now() - start).toBeGreaterThanOrEqual(1000);
    });

    it.each([
      [400, 'bad_request', [400, null, null]],
      [401, 'auth', [200, 'fake-b', 'true']],
      [404, 'model_not_found', [200, 'fake-b', 'true']],
    ])('handles status %i from a model', async (status, errorType, expected) => {
      const { server, close } = await stub((_req, res) => res.writeHead(status).end('{"error":{"message":"no"}}'));
      await useServer(server);
      expect(by(await send())).toEqual(expected);
      expect((await saved()).attempts[0]).toMatchObject({ model: 'fake-a', error_type: errorType });
      // Only a wrong key or a missing model pauses it at once.
      const skipped = (await errorCodeOrOk(await send({ model: 'fake-a' }))) === 'model_unavailable';
      expect(skipped).toBe(status !== 400);
      await close();
    });

    it('never swaps a model the app named', async () => {
      await control('a', { rate500: 1 });
      const res = await send({ model: 'fake-a' });
      expect(res.status).toBe(502);
      expect((await stats('b')).calls).toBe(0);
    });

    it('returns 503 when every model fails', async () => {
      await control('a', { down: true });
      await control('b', { down: true });
      const res = await send();
      expect(res.status).toBe(503);
      expect(await errorCode(res)).toBe('all_models_failed');
      expect((await saved()).attempts).toHaveLength(4);
    });

    it('uses the next model when the queue is full', async () => {
      await stores.db.query(`UPDATE models SET max_slots = 1 WHERE name = 'fake-a'`);
      await control('a', { delayMs: 250 });
      const results = await Promise.all(Array.from({ length: 12 }, () => send()));
      expect(results.map((res) => res.status)).toEqual(Array(12).fill(200));
      const usedB = results.filter((res) => res.headers.get('x-gateway-model') === 'fake-b').length;
      expect(usedB).toBeGreaterThanOrEqual(6);
      expect((await stats('a')).peakActive).toBe(1);
    });

    it('skips a model that cannot handle the request', async () => {
      const tools = [{ type: 'function', function: { name: 'f' } }];
      expect(by(await send({ tools }))[1]).toBe('fake-b');
      expect((await stats('a')).calls).toBe(0);
      const tooLong = await send({ messages: [{ role: 'user', content: 'x'.repeat(40_000) }] });
      expect(tooLong.status).toBe(400);
    });

    it('keeps the whole request inside one deadline', async () => {
      // Both models hang, and waiting for a slot takes time too.
      await control('a', { rateTimeout: 1 });
      await control('b', { delayMs: 5000 });
      const start = performance.now();
      const res = await send({ stream: true });
      expect(res.status).toBe(503);
      expect(performance.now() - start).toBeLessThan(1600);

      await control('a', { rateTimeout: 0, completionTokens: 400, chunkDelayMs: 20 });
      const startStream = performance.now();
      const text = await (await send({ stream: true })).text();
      expect(JSON.parse(events(text).at(-1)!).error.code).toBe('deadline_exceeded');
      expect(performance.now() - startStream).toBeLessThan(1700);
      expect(performance.now() - startStream).toBeGreaterThan(1400);
    });

    it('charges a timed-out call and the fallback, and counts one request', async () => {
      const limited = await newApp({ requests_per_min: 1 });
      await control('a', { rateTimeout: 1 });
      expect((await send({}, { key: limited.key })).status).toBe(200);
      const { requests } = await saved();
      const spent = await spentNano(limited.id);
      expect(nano(requests[0])).toBe(spent);
      expect(spent).toBeGreaterThan(500 * 200);
      expect(await errorCode(await send({}, { key: limited.key }))).toBe('requests_per_min_exceeded');
    });
  });

  describe('circuit breaker', () => {
    it('stops calling a failing model, then lets one test call bring it back', async () => {
      await control('a', { rate500: 1 });
      for (let i = 0; i < 5; i++) expect(by(await send())[1]).toBe('fake-b');
      expect((await stats('a')).calls).toBe(10);
      for (let i = 0; i < 5; i++) expect(by(await send())[1]).toBe('fake-b');
      expect((await stats('a')).calls).toBe(10);
      const direct = await send({ model: 'fake-a' });
      expect(direct.status).toBe(503);
      expect(Number(direct.headers.get('retry-after'))).toBe(1);
      expect(await errorCode(direct)).toBe('model_unavailable');

      // Still broken: the test call fails, its retry is refused, and the pause starts again.
      await wait(750);
      expect(by(await send())[1]).toBe('fake-b');
      expect((await stats('a')).calls).toBe(11);

      await control('a', { rate500: 0, delayMs: 150 });
      await wait(750);
      const results = await Promise.all(Array.from({ length: 20 }, () => send()));
      expect(results.filter((res) => res.headers.get('x-gateway-model') === 'fake-a')).toHaveLength(1);
      expect((await stats('a')).calls).toBe(12);
      expect(by(await send())[1]).toBe('fake-a');
    });

    it('lets another call test the model when the first one is cancelled', async () => {
      await control('a', { rate500: 1 });
      for (let i = 0; i < 5; i++) await send();
      await control('a', { rate500: 0, delayMs: 200 });
      await wait(750);
      const leaving = new AbortController();
      const cancelled = send({}, { signal: leaving.signal });
      await expect.poll(async () => (await stats('a')).active).toBe(1);
      leaving.abort();
      await expect(cancelled).rejects.toThrow();
      await expect.poll(async () => by(await send())[1]).toBe('fake-a');
    });

    it('does not blame a model for cancelled calls', async () => {
      await control('a', { rateTimeout: 1 });
      await Promise.all(
        Array.from({ length: 15 }, () => send({}, { signal: AbortSignal.timeout(100) }).catch(() => {})),
      );
      await expect.poll(async () => (await stats('a')).active).toBe(0);
      await control('a', { rateTimeout: 0 });
      expect(by(await send())[1]).toBe('fake-a');
    });
  });

  it('keeps a long slot when a shorter one is taken after it', async () => {
    const keys = ['active', 'queue', 'leases', 'counter'].map((part) => `slots:{test}:${part}`);
    const acquire = (id: string, ms: number) => stores.redis.eval(ACQUIRE, 4, ...keys, id, 2, 5, ms, 1000);
    expect(await acquire('long', 2000)).toBe('acquired');
    expect(await acquire('short', 50)).toBe('acquired');
    await wait(100);
    expect(await acquire('next', 2000)).toBe('acquired');
    expect(await acquire('too many', 2000)).toBe('waiting');
  });

  describe('streaming', () => {
    it('streams the same text, with usage only when asked', async () => {
      const res = await send({ stream: true });
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      expect(res.headers.get('x-request-id')).toBeTruthy();
      expect(by(res)).toEqual([200, 'fake-a', 'false']);
      const text = await res.text();
      expect(streamedText(text)).toBe('Fake answer from fake-a');
      expect(events(text).at(-1)).toBe('[DONE]');
      expect(text).not.toContain('usage');

      const withUsage = await (await send({ stream: true, stream_options: { include_usage: true } })).text();
      const usage = JSON.parse(events(withUsage).at(-2)!).usage;
      const { requests } = await saved();
      expect(requests).toHaveLength(2);
      for (const row of requests) {
        expect(row).toMatchObject({ status: 'success', output_tokens: usage.completion_tokens });
        expect(row.first_token_ms).toBeGreaterThanOrEqual(0);
        expect(nano(row)).toBeLessThan(500 * 200);
      }
    });

    it('sends the first token before the answer is finished', async () => {
      await control('a', { completionTokens: 10, chunkDelayMs: 50 });
      const start = performance.now();
      const res = await send({ stream: true });
      const firstMs = performance.now() - start;
      await res.text();
      expect(firstMs).toBeLessThan(200);
      expect(performance.now() - start).toBeGreaterThan(400);
    });

    it('falls back before the first token', async () => {
      await control('a', { rate500: 1 });
      const res = await send({ stream: true });
      expect(by(res)).toEqual([200, 'fake-b', 'true']);
      expect(streamedText(await res.text())).toBe('Fake answer from fake-b');
    });

    it('ends with an error after the first token, and never mixes two answers', async () => {
      await control('a', { dropAfterChunks: 2, chunkDelayMs: 20 });
      const res = await send({ stream: true });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(streamedText(text)).toBe('Fake answer ');
      expect(JSON.parse(events(text).at(-1)!).error.code).toBe('model_connection');
      expect(text).not.toContain('[DONE]');
      expect((await stats('b')).calls).toBe(0);
      const { requests } = await saved();
      expect(requests[0]).toMatchObject({ status: 'error', error_type: 'connection' });
      expect(nano(requests[0])).toBeGreaterThan(500 * 200);
    });

    it('returns a normal error when nothing was streamed yet', async () => {
      await control('a', { rate500: 1 });
      const res = await send({ model: 'fake-a', stream: true });
      expect(res.status).toBe(502);
      expect(await errorCode(res)).toBe('model_server_error');
    });

    it('reads events that are split anywhere, even inside a character', async () => {
      const chunk = (choice: object) => `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\r\n\r\n`;
      const bytes = Buffer.from(
        chunk({ delta: { role: 'assistant' } }) +
          chunk({ delta: { content: 'नमस्ते 👋' } }) +
          chunk({ delta: {}, finish_reason: 'stop' }) +
          'data: [DONE]\r\n\r\n',
      );
      const { server, close } = await stub(async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const byte of bytes) {
          res.write(Buffer.from([byte]));
          await new Promise(setImmediate);
        }
        res.end();
      });
      await useServer(server);
      expect(streamedText(await (await send({ model: 'fake-a', stream: true })).text())).toBe('नमस्ते 👋');
      await close();
    });

    it.each([true, false])('cancels the model call when the app disconnects (stream: %s)', async (stream) => {
      await stores.db.query(`UPDATE models SET max_slots = 1 WHERE name = 'fake-a'`);
      await control('a', stream ? { completionTokens: 400, chunkDelayMs: 100 } : { delayMs: 250 });
      const { id, key } = await newApp({});
      const leaving = new AbortController();
      const answer = send({ model: 'fake-a', stream }, { key, signal: leaving.signal });
      if (stream) await answer;
      await expect.poll(async () => (await stats('a')).active).toBe(1);
      leaving.abort();
      if (!stream) await expect(answer).rejects.toThrow();
      await expect.poll(() => stats('a')).toMatchObject({ active: 0, cancelled: 1 });

      // The only slot is free again, and nothing else was tried.
      await control('a', { completionTokens: 0, chunkDelayMs: 0, delayMs: 0 });
      expect((await send({ model: 'fake-a' })).status).toBe(200);
      expect((await stats('a')).calls).toBe(2);
      const { requests } = await saved();
      expect(requests[0]).toMatchObject({ status: 'error', error_type: 'cancelled' });
      expect(await spentNano(id)).toBe(nano(requests[0]));
      expect(nano(requests[0])).toBeGreaterThan(500 * 200);
    });

    it('frees the slot of an app that stops reading', async () => {
      await stores.db.query(`UPDATE models SET max_slots = 1 WHERE name = 'fake-a'`);
      await control('a', { completionTokens: 300_000 });
      const { id, key } = await newApp({});
      const body = JSON.stringify({ model: 'fake-a', stream: true, max_tokens: 300_000, messages });
      const { port, hostname } = new URL(url);
      const socket = connect(Number(port), hostname);
      socket.pause();
      socket.on('error', () => {});
      socket.write(
        `POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${key}\r\n` +
          `content-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
      );
      await expect.poll(async () => (await stats('a')).calls).toBe(1);
      await wait(1700);
      await control('a', { completionTokens: 0 });
      expect((await send({ model: 'fake-a' })).status).toBe(200);
      const { requests } = await saved();
      expect(requests.find((row: any) => row.app_id === id)).toMatchObject({ error_type: 'deadline_exceeded' });
      socket.destroy();
    });

    it('charges nothing when the app leaves the queue', async () => {
      await stores.db.query(`UPDATE models SET max_slots = 1 WHERE name = 'fake-a'`);
      await control('a', { delayMs: 200 });
      const { id, key } = await newApp({});
      const first = send({ model: 'fake-a' });
      await expect.poll(async () => (await stats('a')).active).toBe(1);
      await expect(send({ model: 'fake-a' }, { key, signal: AbortSignal.timeout(60) })).rejects.toThrow();
      expect((await first).status).toBe(200);
      await expect.poll(() => spentNano(id)).toBe(0);
      expect((await stats('a')).calls).toBe(1);
    });
  });

  describe('outages', () => {
    const breakPostgres = () => {
      const down = () => Promise.reject(new Error('PostgreSQL is down'));
      const db = app.get(DataSource);
      const spies = [
        vi.spyOn(db, 'query').mockImplementation(down),
        vi.spyOn(db, 'transaction').mockImplementation(down),
        vi.spyOn(db, 'createQueryRunner').mockImplementation(() => {
          throw new Error('PostgreSQL is down');
        }),
      ];
      return () => spies.forEach((spy) => spy.mockRestore());
    };
    const breakRedis = () => {
      const redis = app.get(RedisService);
      const spies = [
        vi.spyOn(redis, 'run').mockRejectedValue(new Error('Redis is down')),
        vi.spyOn(redis, 'available', 'get').mockReturnValue(false),
      ];
      return () => spies.forEach((spy) => spy.mockRestore());
    };

    it('answers known apps while PostgreSQL is down, and saves the logs later', async () => {
      const unknown = await newApp({});
      await send();
      const repair = breakPostgres();
      const sentAt = Date.now();
      expect((await send()).status).toBe(200);
      const refused = await send({}, { key: unknown.key });
      expect(refused.status).toBe(503);
      expect(await errorCode(refused)).toBe('settings_unavailable');
      await wait(300);
      repair();
      await wait(1000);
      const { requests } = await saved();
      expect(requests).toHaveLength(2);
      expect(Math.abs(requests[1].created_at.getTime() - sentAt)).toBeLessThan(200);
    });

    it('uses strict limits while Redis is down, then adds the spending back', async () => {
      const { id, key } = await newApp({ requests_per_min: 50 });
      expect((await send({}, { key })).status).toBe(200);
      const before = await spentNano(id);
      const repair = breakRedis();
      const results = await Promise.all(Array.from({ length: 20 }, () => send({}, { key })));
      expect(results.filter((res) => res.status === 200)).toHaveLength(5);
      expect(results.filter((res) => res.status === 429)).toHaveLength(15);
      expect(await spentNano(id)).toBe(before);
      repair();
      await expect.poll(() => spentNano(id), { timeout: 3000 }).toBe(before * 6);
      const { requests } = await saved();
      expect(requests.reduce((sum: number, row: any) => sum + nano(row), 0)).toBe(before * 6);
    });

    it('still falls back while Redis is down', async () => {
      const repair = breakRedis();
      await control('a', { down: true });
      for (let i = 0; i < 6; i++) expect(by(await send())).toEqual([200, 'fake-b', 'true']);
      // This gateway paused the model by itself after 5 failures in a row.
      expect((await stats('a')).calls).toBe(5);
      repair();
    });

    it('refuses requests when both are down', async () => {
      await send();
      const repairs = [breakPostgres(), breakRedis()];
      const res = await send();
      expect(res.status).toBe(503);
      expect(await errorCode(res)).toBe('limits_unavailable');
      expect((await stats('a')).calls).toBe(1);
      for (const repair of repairs) repair();
      // The refusal waited in memory, and is saved once a store is back.
      await wait(1000);
      expect((await saved()).requests.at(-1)).toMatchObject({ status: 'error', error_type: 'limits_unavailable' });
    });

    it('never lets ten gateways overspend a budget without Redis', async () => {
      const callNano = 1_000_000;
      const max = { tokens: 1, nanoUsd: callNano };
      const { id } = await newApp({});
      const owner = { id, requestsPerMin: 1e6, tokensPerMin: 1e9, monthlyBudget: '0.1' } as AppEntity; // 100 calls
      const gateways = Array.from({ length: 10 }, () => new LocalLimits(stores.db, testConfig(stores)));
      const tryAll = async (gateway: LocalLimits, calls: number) =>
        (await Promise.allSettled(Array.from({ length: calls }, () => gateway.reserve(owner, max, 1)))).flatMap(
          (result) => (result.status === 'fulfilled' ? [result.value] : []),
        );

      const running = await tryAll(gateways[0], 30); // Still running at the end, so nobody else can see it.
      let started = running.length;
      for (let round = 0; round < 3; round++) {
        for (const gateway of gateways.slice(1)) {
          for (const outage of await tryAll(gateway, 15)) {
            started++;
            gateway.settle(id, outage, max, max);
            await stores.db.query(
              `INSERT INTO requests (id, app_id, prompt_hash, tier, route_reason, status, input_tokens, output_tokens, estimated_cost, latency_ms)
               VALUES (gen_random_uuid(), $1, '', '', '', 'success', 0, 0, $2, 0)`,
              [id, callNano / 1e9],
            );
            gateway.saved(id, callNano);
          }
        }
      }
      expect(running).toHaveLength(10);
      expect(started).toBeGreaterThan(40);
      expect(started).toBeLessThanOrEqual(100);
    });

    it('tells Redis about calls that are still running when it comes back', async () => {
      const { id, key } = await newApp({});
      const repair = breakRedis();
      await control('a', { delayMs: 280 });
      const answer = send({}, { key });
      await expect.poll(async () => (await stats('a')).active).toBe(1);
      repair();
      // Another request makes the gateway tell Redis at once: one full reservation, plus its own.
      const other = send({}, { key });
      await expect.poll(() => spentNano(id), { interval: 10 }).toBeGreaterThan(2 * 500 * 200);
      expect((await answer).status).toBe(200);
      expect((await other).status).toBe(200);
      const { requests } = await saved();
      const total = requests.reduce((sum: number, row: any) => sum + nano(row), 0);
      await expect.poll(() => spentNano(id), { timeout: 3000 }).toBe(total);
    });
  });

  async function stub(handler: Parameters<typeof createServer>[1]) {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))) };
  }
  const useServer = (server: Server) =>
    stores.db.query(`UPDATE models SET base_urls = ARRAY[$1::text] WHERE name = 'fake-a'`, [
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ]);
  const errorCodeOrOk = async (res: Response) => (res.ok ? 'ok' : errorCode(res));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
});
