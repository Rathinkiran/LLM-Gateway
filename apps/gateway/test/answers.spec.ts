import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { buildFakeProvider } from 'fake-provider';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { MetricsService } from '../src/metrics/metrics.service.js';
import { joinChunks, splitIntoChunks } from '../src/providers/chunks.js';
import { RedisService } from '../src/redis.js';
import { scoreRequest } from '../src/router/score.js';
import { UsageService } from '../src/usage/usage.service.js';
import { ADMIN_KEY, clearKeys, createTestStores, testConfig } from './helpers.js';

const answerSchema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};
const json = (schema: object = answerSchema) => ({
  response_format: { type: 'json_schema', json_schema: { name: 'a', schema } },
});

describe('cache, routing and format checks', () => {
  const names = ['fake-a', 'fake-b', 'fake-a2', 'fake-a3'] as const;
  const fakes = Object.fromEntries(names.map((name) => [name, buildFakeProvider(name)])) as Record<
    (typeof names)[number],
    ReturnType<typeof buildFakeProvider>
  >;
  const urls: Record<string, string> = {};
  let stores: Awaited<ReturnType<typeof createTestStores>>;
  let app: NestFastifyApplication;
  let url: string;
  let main: { id: string; key: string };

  beforeAll(async () => {
    stores = await createTestStores(12);
    for (const name of names) urls[name] = await fakes[name].listen({ port: 0, host: '127.0.0.1' });
    app = await createApp({ ...testConfig(stores), embeddingUrl: urls['fake-a3'] });
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    main = await newApp({});
  });

  afterAll(async () => {
    await app?.close();
    await Promise.all(names.map((name) => fakes[name].close()));
    await stores?.destroy();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    for (const name of names) await fakes[name].inject({ method: 'POST', url: '/control/reset' });
    await app.get(UsageService).flush();
    await stores.logsSaved();
    await stores.db.query('TRUNCATE requests, attempts');
    await setServers('fake-a', ['fake-a']);
    await setServers('fake-b', ['fake-b']);
    for (const pattern of ['breaker:*', 'slots:*', 'cache:*', 'flight:*']) await clearKeys(stores.redis, pattern);
  });

  const setServers = (model: string, servers: (typeof names)[number][]) =>
    stores.db.query('UPDATE models SET base_urls = $1, max_slots = 50 WHERE name = $2', [servers.map((s) => urls[s]), model]);
  const control = (name: (typeof names)[number], payload: object) =>
    fakes[name].inject({ method: 'POST', url: '/control', payload });
  const calls = async (name: (typeof names)[number]) => (await fakes[name].inject('/control')).json().calls;

  async function newApp(limits: object): Promise<{ id: string; key: string }> {
    const post = async (path: string, body: object) =>
      (await (
        await fetch(`${url}/admin/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}` },
          body: JSON.stringify(body),
        })
      ).json()) as any;
    const { id } = await post('apps', {
      name: 'answers',
      requests_per_min: 100_000,
      tokens_per_min: 100_000_000,
      monthly_budget: 100,
      ...limits,
    });
    return { id, key: (await post(`apps/${id}/keys`, {})).key };
  }

  const send = (
    body: object = {},
    { key = main.key, headers = {}, signal }: { key?: string; headers?: object; signal?: AbortSignal } = {},
  ) =>
    fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], ...body }),
      signal,
    });
  const cacheOf = (res: Response) => res.headers.get('x-gateway-cache');
  const modelOf = (res: Response) => res.headers.get('x-gateway-model');
  const reasonOf = (res: Response) => res.headers.get('x-gateway-reason');
  const contentOf = async (res: Response) => ((await res.json()) as any).choices[0].message.content;
  const streamed = (text: string) =>
    text
      .split('\n\n')
      .filter((event) => event && !event.includes('[DONE]'))
      .map((event) => JSON.parse(event.slice(6)).choices[0]?.delta?.content ?? '')
      .join('');
  async function saved() {
    await app.get(UsageService).flush();
    await stores.logsSaved();
    return {
      requests: await stores.db.query('SELECT * FROM requests ORDER BY created_at'),
      attempts: await stores.db.query('SELECT * FROM attempts ORDER BY created_at, attempt_no'),
    };
  }

  describe('cache', () => {
    it('answers a repeated request without a model, at no cost', async () => {
      const first = await send({ temperature: 0 });
      const second = await send({ temperature: 0 });
      expect([cacheOf(first), cacheOf(second)]).toEqual(['miss', 'hit']);
      expect(await second.json()).toEqual(await first.json());
      expect(await calls('fake-a')).toBe(1);
      const { requests, attempts } = await saved();
      expect(attempts).toHaveLength(1);
      expect(requests[1]).toMatchObject({ cache_hit: true, status: 'success', input_tokens: 0, output_tokens: 0 });
      expect(Number(requests[1].estimated_cost)).toBe(0);
      expect(requests[1].final_model_id).toBe(requests[0].final_model_id);
    });

    it('never shares an answer between apps', async () => {
      const other = await newApp({});
      await send({ temperature: 0 });
      expect(cacheOf(await send({ temperature: 0 }, { key: other.key }))).toBe('miss');
      expect(await calls('fake-a')).toBe(2);
    });

    it.each([
      ['the default temperature', {}, {}],
      ['no-store', { temperature: 0 }, { 'cache-control': 'no-store' }],
    ])('is not used with %s', async (_name, body, headers) => {
      for (let i = 0; i < 2; i++) expect(cacheOf(await send(body, { headers }))).toBe('skip');
      expect(await calls('fake-a')).toBe(2);
    });

    it('is not used by an app that turned it off', async () => {
      const { key } = await newApp({ cache_enabled: false });
      for (let i = 0; i < 2; i++) expect(cacheOf(await send({ temperature: 0 }, { key }))).toBe('skip');
    });

    it('can be asked for at any temperature', async () => {
      const headers = { 'x-gateway-cache': 'true' };
      expect(cacheOf(await send({ temperature: 0.7 }, { headers }))).toBe('miss');
      expect(cacheOf(await send({ temperature: 0.7 }, { headers }))).toBe('hit');
    });

    it('treats any other setting as another request, but not the order of fields', async () => {
      await send({ temperature: 0, seed: 1, top_p: 1 });
      expect(cacheOf(await send({ top_p: 1, seed: 1, temperature: 0 }))).toBe('hit');
      expect(cacheOf(await send({ temperature: 0, seed: 2, top_p: 1 }))).toBe('miss');
      expect(cacheOf(await send({ temperature: 0, seed: 1, top_p: 1, model: 'fake-a' }))).toBe('miss');
      expect(cacheOf(await send({ temperature: 0, seed: 1, top_p: 1, ...json() }))).toBe('miss');
    });

    it('works between streams and normal replies', async () => {
      const text = await (await send({ temperature: 0, stream: true })).text();
      const normal = await send({ temperature: 0 });
      expect(cacheOf(normal)).toBe('hit');
      expect(await contentOf(normal)).toBe(streamed(text));
      const again = await send({ temperature: 0, stream: true });
      expect(cacheOf(again)).toBe('hit');
      const replay = await again.text();
      expect(streamed(replay)).toBe('Fake answer from fake-a');
      expect(replay.endsWith('data: [DONE]\n\n')).toBe(true);
      expect(await calls('fake-a')).toBe(1);
    });

    it('never saves errors or half a stream', async () => {
      await control('fake-a', { rate500: 1 });
      expect((await send({ model: 'fake-a', temperature: 0 })).status).toBe(502);
      await clearKeys(stores.redis, 'breaker:*');
      await control('fake-a', { rate500: 0, dropAfterChunks: 2, chunkDelayMs: 10 });
      await (await send({ model: 'fake-a', temperature: 0, stream: true })).text();
      await control('fake-a', { dropAfterChunks: 0 });
      expect(cacheOf(await send({ model: 'fake-a', temperature: 0 }))).toBe('miss');
    });

    it('sends one of many identical requests to the model', async () => {
      await control('fake-a', { delayMs: 150 });
      const results = await Promise.all(Array.from({ length: 50 }, (_, i) => send({ temperature: 0, stream: i % 2 === 0 })));
      expect(results.filter((res) => cacheOf(res) === 'hit')).toHaveLength(49);
      expect(await calls('fake-a')).toBe(1);
    });

    it('lets a waiting request take over when the first one leaves', async () => {
      await control('fake-a', { delayMs: 200 });
      const leaving = new AbortController();
      const first = send({ temperature: 0 }, { signal: leaving.signal });
      await expect.poll(() => calls('fake-a')).toBe(1);
      const waiting = Array.from({ length: 5 }, () => send({ temperature: 0 }));
      leaving.abort();
      await expect(first).rejects.toThrow();
      expect((await Promise.all(waiting)).every((res) => res.status === 200)).toBe(true);
      expect(await calls('fake-a')).toBe(2);
    });

    it('counts hits towards the request limit, but needs no budget for them', async () => {
      const { id, key } = await newApp({ requests_per_min: 3 });
      await send({ temperature: 0 }, { key });
      await stores.db.query('UPDATE apps SET monthly_budget = 0.000002 WHERE id = $1', [id]);
      expect(cacheOf(await send({ temperature: 0 }, { key }))).toBe('hit');
      expect((await send({ temperature: 0, seed: 9 }, { key })).status).toBe(429);
      expect(((await (await send({ temperature: 0 }, { key })).json()) as any).error.code).toBe('requests_per_min_exceeded');
    });

    it('is skipped while Redis is down', async () => {
      vi.spyOn(app.get(RedisService), 'run').mockRejectedValue(new Error('Redis is down'));
      for (let i = 0; i < 2; i++) expect(cacheOf(await send({ temperature: 0 }))).toBe('skip');
      expect(await calls('fake-a')).toBe(2);
    });
  });

  describe('similar questions', () => {
    const first = 'What is the capital city of France today?';
    const second = 'What is the capital city of France right now today?';
    const ask = (content: unknown, body: object = {}, options: { key?: string; headers?: object } = {}) =>
      send({ messages: [{ role: 'user', content }], ...body }, { headers: { 'x-gateway-cache': 'similar' }, ...options });
    beforeEach(() => control('fake-a', { oneTokenReply: 'Yes' }));

    it('get the earlier answer if the small model agrees, and pay only for that check', async () => {
      const original = await ask(first);
      expect(cacheOf(original)).toBe('miss');
      const similar = await ask(second);
      expect([cacheOf(similar), reasonOf(similar), modelOf(similar)]).toEqual(['similar', 'similar question', 'fake-a']);
      expect(await similar.json()).toEqual(await original.json());
      expect(await calls('fake-a')).toBe(2);
      const { requests, attempts } = await saved();
      expect(requests[1]).toMatchObject({ cache_hit: true, status: 'success', input_tokens: 0, output_tokens: 0 });
      expect(attempts[1]).toMatchObject({ request_id: requests[1].id, status: 'success', output_tokens: 1 });
      expect(Number(requests[1].estimated_cost)).toBeGreaterThan(0);
      // Asked again, it needs no check, and still says that the answer was for a similar question.
      const again = await ask(second);
      expect([cacheOf(again), await calls('fake-a')]).toEqual(['similar', 2]);
      expect(cacheOf(await ask(first))).toBe('hit');
    });

    it('can be streamed', async () => {
      await ask(first);
      const res = await ask(second, { stream: true });
      expect(cacheOf(res)).toBe('similar');
      expect(streamed(await res.text())).toBe('Fake answer from fake-a');
    });

    it('get a new answer if the small model says no', async () => {
      await control('fake-a', { oneTokenReply: 'No' });
      await ask(first);
      const res = await ask(second);
      expect([cacheOf(res), await contentOf(res)]).toEqual(['miss', 'Fake answer from fake-a']);
      expect(await calls('fake-a')).toBe(3);
    });

    it('are not checked at all if they look different', async () => {
      await ask(first);
      expect(cacheOf(await ask('How do I cook rice?'))).toBe('miss');
      expect(await calls('fake-a')).toBe(2);
    });

    it('never cross apps, system prompts or settings', async () => {
      const other = await newApp({});
      await ask(first);
      const system = { messages: [{ role: 'system', content: 'Answer in French.' }, { role: 'user', content: second }] };
      expect(cacheOf(await ask(second, {}, { key: other.key, headers: { 'x-gateway-cache': 'similar' } }))).toBe('miss');
      expect(cacheOf(await ask(second, system))).toBe('miss');
      expect(cacheOf(await ask(second, { max_tokens: 20 }))).toBe('miss');
      expect(await calls('fake-a')).toBe(4);
    });

    it('never reach a request that did not ask for them', async () => {
      await ask(first);
      expect(cacheOf(await ask(second))).toBe('similar');
      const exact = { headers: { 'x-gateway-cache': 'true' } };
      expect(cacheOf(await ask(second, {}, exact))).toBe('miss');
      expect(cacheOf(await ask(second, {}, exact))).toBe('hit');
    });

    it.each([
      ['a conversation', { messages: [{ role: 'user', content: first }, { role: 'assistant', content: 'Paris' }, { role: 'user', content: second }] }],
      ['a long question', { messages: [{ role: 'user', content: `${second} `.repeat(10) }] }],
      ['a JSON answer', { messages: [{ role: 'user', content: second }], ...json() }],
    ])('are not looked up for %s', async (_name, body) => {
      await ask(first, 'response_format' in body ? json() : {});
      const before = await calls('fake-a');
      expect(cacheOf(await ask('', body))).toBe('miss');
      expect(await calls('fake-a')).toBe(before + 1);
    });

    it('do not fail a request when the check fails', async () => {
      await ask(first);
      await control('fake-a', { down: true });
      const res = await ask(second);
      expect([res.status, cacheOf(res), modelOf(res)]).toEqual([200, 'miss', 'fake-b']);
    });

    it('are forgotten within an hour, with at most 100 kept', async () => {
      for (let i = 0; i < 102; i++) await ask(`word${i} other${i} third${i}`);
      const [list] = await stores.redis.keys('cache:similar:*');
      expect(await stores.redis.llen(list)).toBe(100);
      expect(await stores.redis.ttl(list)).toBeGreaterThan(0);
      expect(await stores.redis.ttl(list)).toBeLessThanOrEqual(3600);
    });

    // Last, because the gateway then leaves the embedding model alone for 10 seconds.
    it('are skipped while the embedding model is down', async () => {
      await ask(first);
      await control('fake-a3', { down: true });
      const res = await ask(second);
      expect([res.status, cacheOf(res)]).toEqual([200, 'miss']);
      expect(await calls('fake-a')).toBe(2);
    });
  });

  describe('router', () => {
    const score = (content: unknown, extra: object = {}) =>
      scoreRequest({ model: 'auto', max_tokens: 10, messages: [{ role: 'user', content }], ...extra });
    const nested = json({ type: 'object', properties: { items: { type: 'array', items: { type: 'object' } } } });

    it.each([
      ['hi', {}, 'score=0'],
      ['Classify: my order is late', {}, 'score=-2: simple task'],
      ['Compare these two plans', {}, 'score=2: reasoning'],
      ['I explained the comparable airplane', {}, 'score=0'],
      ['```\nx\n```', {}, 'score=2: code'],
      ['TypeError: x is not a function\n    at run (app.js:10:5)', {}, 'score=2: code'],
      ['We function well as a class, import duties included', {}, 'score=0'],
      ['Debug this: const a = 1;', {}, 'score=4: code, reasoning'],
      ['word '.repeat(1300), {}, 'score=2: long prompt'],
      ['Extract the items', nested, 'score=-1: nested JSON, simple task'],
      [[{ type: 'text', text: 'Prove it' }], {}, 'score=2: reasoning'],
    ])('scores %j', (content, extra, reason) => {
      expect(score(content, extra).reason).toBe(reason);
    });

    it('stays fast on long repetitive text', () => {
      const start = performance.now();
      for (const text of ['SELECT ', 'const a ', '\n   at x', '   \n']) score(text.repeat(100_000));
      expect(performance.now() - start).toBeLessThan(500);
    });

    it('ignores the system prompt', () => {
      const messages = [
        { role: 'system', content: 'Plan and compare carefully.' },
        { role: 'user', content: 'hi' },
      ];
      expect(scoreRequest({ model: 'auto', max_tokens: 10, messages }).score).toBe(0);
    });

    it('sends hard requests to the large model, easy ones to the small one, and saves why', async () => {
      const hard = await send({ messages: [{ role: 'user', content: 'Compare A and B' }] });
      expect([modelOf(hard), hard.headers.get('x-gateway-fallback')]).toEqual(['fake-b', 'false']);
      expect(reasonOf(hard)).toBe('score=2: reasoning');
      expect(modelOf(await send())).toBe('fake-a');
      const { requests } = await saved();
      expect(requests.map((row: any) => [row.tier, row.route_reason])).toEqual([
        ['large', 'score=2: reasoning'],
        ['small', 'score=0'],
      ]);
    });
  });

  describe('first-word check', () => {
    const cutOff = (value: number | null) =>
      stores.db.query(`UPDATE models SET min_first_logprob = $1 WHERE name = 'fake-a'`, [value]);
    const ask = (body: object = {}) => send({ reasoning_effort: 'none', ...body });
    const reasons = async () => (await saved()).requests.map((row: any) => row.route_reason);
    beforeEach(() => cutOff(-0.2));
    afterAll(() => cutOff(null));

    it.each([false, true])('keeps a sure request on the small model, with stream=%s', async (stream) => {
      await control('fake-a', { firstLogprob: -0.1 });
      const res = await ask({ stream });
      expect([modelOf(res), res.headers.get('x-gateway-fallback')]).toEqual(['fake-a', 'false']);
      const text = await res.text();
      expect(stream ? streamed(text) : JSON.parse(text).choices[0].message.content).toBe('Fake answer from fake-a');
      expect(text).not.toContain('logprob');
      expect([await calls('fake-a'), await calls('fake-b')]).toEqual([1, 0]);
      const { requests, attempts } = await saved();
      expect(requests[0]).toMatchObject({ route_reason: 'first word 90.5% sure', tier: 'small' });
      expect(requests[0].output_tokens).toBeGreaterThan(0);
      expect(attempts.map((row: any) => row.status)).toEqual(['success']);
    });

    it.each([false, true])('stops an unsure small model and uses the large one, with stream=%s', async (stream) => {
      await control('fake-a', { firstLogprob: -0.5, chunkDelayMs: 50 });
      const res = await ask({ stream });
      expect(reasonOf(res)).toBe('first word 60.7% sure, so large model');
      // Not a fallback: no model failed.
      expect([modelOf(res), res.headers.get('x-gateway-fallback')]).toEqual(['fake-b', 'false']);
      const text = await res.text();
      expect(stream ? streamed(text) : JSON.parse(text).choices[0].message.content).toBe('Fake answer from fake-b');
      await vi.waitFor(async () => expect((await fakes['fake-a'].inject('/control')).json()).toMatchObject({ cancelled: 1, active: 0 }));

      const { requests, attempts } = await saved();
      expect(requests[0]).toMatchObject({ route_reason: 'first word 60.7% sure, so large model', tier: 'large', status: 'success' });
      expect(attempts.map((row: any) => [row.status, row.error_type])).toEqual([
        ['unsure', null],
        ['success', null],
      ]);
    });

    it('charges an unsure call for its prompt and one word, not for a whole reply', async () => {
      await stores.db.query(`UPDATE models SET input_price = 0, output_price = 1000 WHERE name = 'fake-a'`);
      await stores.db.query(`UPDATE models SET input_price = 0, output_price = 0 WHERE name = 'fake-b'`);
      try {
        await control('fake-a', { firstLogprob: -0.5 });
        await ask();
        // 1,000 USD per million tokens is 0.001 for one.
        expect(Number((await saved()).requests[0].estimated_cost)).toBe(0.001);
      } finally {
        await stores.db.query(`UPDATE models SET input_price = 0.05, output_price = 0.2 WHERE name = 'fake-a'`);
        await stores.db.query(`UPDATE models SET input_price = 0.1, output_price = 0.4 WHERE name = 'fake-b'`);
      }
    });

    it('goes back to the unsure model if the large one fails', async () => {
      await control('fake-a', { firstLogprob: -0.5 });
      await control('fake-b', { down: true });
      const res = await ask();
      expect([res.status, modelOf(res), res.headers.get('x-gateway-fallback')]).toEqual([200, 'fake-a', 'true']);
      expect(reasonOf(res)).toBe('first word 60.7% sure, so large model; fake-b failed: connection');
      expect(await reasons()).toEqual(['first word 60.7% sure, so large model; fake-b failed: connection']);
    });

    it('uses the large model if the small one fails before its first word', async () => {
      await control('fake-a', { down: true });
      expect(modelOf(await ask())).toBe('fake-b');
      expect(await reasons()).toEqual(['first word not checked; fake-a failed: connection']);
    });

    it('keeps the request on the small model if that gives no score', async () => {
      await control('fake-a', { firstLogprob: null });
      expect(modelOf(await ask())).toBe('fake-a');
      expect(await reasons()).toEqual(['first word without a score']);
    });

    it('asks no model for a saved answer', async () => {
      await control('fake-a', { firstLogprob: -0.5 });
      await ask({ temperature: 0 });
      const again = await ask({ temperature: 0 });
      expect([cacheOf(again), modelOf(again)]).toEqual(['hit', 'fake-b']);
      expect([await calls('fake-a'), await calls('fake-b')]).toEqual([1, 1]);
    });

    it.each([
      ['thinking', { reasoning_effort: undefined }],
      ['JSON', json()],
      ['logprobs for the app', { logprobs: true }],
      ['an image', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }] }],
      ['a named model', { model: 'fake-a' }],
    ])('is not used for %s', async (_name, body) => {
      await control('fake-a', { firstLogprob: -0.5 });
      expect(modelOf(await ask(body))).toBe('fake-a');
      expect(await reasons()).toEqual([expect.stringMatching(/^(score=|named by app)/)]);
    });

    it('is not used without a cut-off', async () => {
      await cutOff(null);
      await control('fake-a', { firstLogprob: -0.5 });
      expect(modelOf(await ask())).toBe('fake-a');
      expect(await reasons()).toEqual(['score=0']);
    });
  });

  describe('format checks', () => {
    it('repairs a broken answer once, on the same model', async () => {
      await control('fake-a', { brokenJsonNext: 1 });
      const res = await send(json());
      expect([res.status, modelOf(res), res.headers.get('x-gateway-fallback')]).toEqual([200, 'fake-a', 'false']);
      expect(JSON.parse(await contentOf(res))).toHaveProperty('answer');
      const { requests, attempts } = await saved();
      expect(attempts.map((a: any) => [a.status, a.error_type])).toEqual([
        ['error', 'invalid_format'],
        ['success', null],
      ]);
      expect(attempts[1].input_tokens).toBeGreaterThan(attempts[0].input_tokens);
      const tokens = attempts.reduce((sum: number, a: any) => sum + a.input_tokens * 50 + a.output_tokens * 200, 0);
      expect(Math.round(Number(requests[0].estimated_cost) * 1e9)).toBe(tokens);
    });

    it('moves to the next model after a failed repair', async () => {
      await control('fake-a', { rateBrokenJson: 1 });
      const res = await send(json());
      expect([modelOf(res), res.headers.get('x-gateway-fallback')]).toEqual(['fake-b', 'true']);
      expect(await calls('fake-a')).toBe(2);
      expect((await saved()).requests[0].route_reason).toBe('score=0; fake-a failed: invalid_format');
    });

    it('moves on when only the repair is too large for the app', async () => {
      const body = { ...json(), max_tokens: 100 };
      const request = { model: 'auto', messages: [{ role: 'user', content: 'hi' }], ...body };
      const { key } = await newApp({ tokens_per_min: Buffer.byteLength(JSON.stringify(request)) + 256 + 100 + 20 });
      await control('fake-a', { brokenJsonNext: 1 });
      const res = await send({ ...body, model: 'fake-a' }, { key });
      expect([res.status, ((await res.json()) as any).error.code]).toEqual([502, 'model_invalid_format']);
    });

    it('does not repair an answer that was cut off', async () => {
      const res = await send({ ...json(), model: 'fake-a', max_tokens: 3 });
      expect(res.status).toBe(502);
      expect(((await res.json()) as any).error.message).toContain('max_tokens');
      expect(await calls('fake-a')).toBe(1);
    });

    it('never returns or saves an invalid answer', async () => {
      await control('fake-a', { rateBrokenJson: 1 });
      const res = await send({ ...json(), model: 'fake-a', temperature: 0 });
      expect(res.status).toBe(502);
      expect(((await res.json()) as any).error.code).toBe('model_invalid_format');
      await control('fake-a', { rateBrokenJson: 0 });
      expect(cacheOf(await send({ ...json(), model: 'fake-a', temperature: 0 }))).toBe('miss');
    });

    it('checks the schema, not only the syntax', async () => {
      const wrong = { type: 'object', properties: { total: { type: 'number' } }, required: ['total'] };
      expect((await send({ ...json(wrong), model: 'fake-a' })).status).toBe(502);
      expect((await send({ response_format: { type: 'json_object' } })).status).toBe(200);
    });

    it('checks a stream before sending any of it', async () => {
      await control('fake-a', { rateBrokenJson: 1 });
      const res = await send({ ...json(), stream: true });
      expect(modelOf(res)).toBe('fake-b');
      expect(JSON.parse(streamed(await res.text()))).toEqual({ answer: 'Fake answer from fake-b' });
    });

    it.each([
      ['no schema', { response_format: { type: 'json_schema' } }],
      ['a bad schema', json({ type: 'banana' })],
      ['a schema from another site', json({ $ref: 'https://example.com/schema.json' })],
      ['an async schema', json({ $async: true, type: 'object', required: ['total'] })],
      ['a huge schema', json({ description: 'x'.repeat(70_000) })],
    ])('refuses %s before calling a model, and saves that', async (_name, body) => {
      expect((await send(body)).status).toBe(400);
      expect(await calls('fake-a')).toBe(0);
      expect((await saved()).requests[0]).toMatchObject({ status: 'error', error_type: 'invalid_request', tier: null });
    });

    it.each(['http://json-schema.org/draft-07/schema#', 'https://json-schema.org/draft/2020-12/schema'])(
      'accepts %s, and the same $id twice',
      async ($schema) => {
        for (const type of ['string', 'number']) {
          const schema = { ...answerSchema, $schema, $id: 'same', properties: { answer: { type } } };
          expect((await send({ ...json(schema), model: 'fake-a' })).status).toBe(type === 'string' ? 200 : 502);
        }
      },
    );
  });

  describe('load balancing', () => {
    it('sends less work to a slow server', async () => {
      await setServers('fake-a', ['fake-a', 'fake-a2', 'fake-a3']);
      await control('fake-a', { delayMs: 200 });
      for (const name of ['fake-a2', 'fake-a3'] as const) await control(name, { delayMs: 10 });
      let left = 300;
      await Promise.all(
        Array.from({ length: 12 }, async () => {
          while (left-- > 0) expect((await send()).status).toBe(200);
        }),
      );
      const [slow, ...fast] = await Promise.all([calls('fake-a'), calls('fake-a2'), calls('fake-a3')]);
      console.log(`load balancing: slow server ${slow} calls, fast servers ${fast.join(' and ')}`);
      expect(slow).toBeLessThan(60);
      expect(Math.min(...fast)).toBeGreaterThan(80);
    });

    it('retries on another server, and leaves out one that keeps failing', async () => {
      await setServers('fake-a', ['fake-a', 'fake-a2', 'fake-a3']);
      await control('fake-a', { down: true });
      for (let i = 0; i < 60; i++) {
        const res = await send();
        expect([res.status, modelOf(res), res.headers.get('x-gateway-fallback')]).toEqual([200, 'fake-a', 'false']);
        if ((await calls('fake-a')) >= 10) break;
      }
      expect(await calls('fake-a')).toBe(10);
      for (let i = 0; i < 20; i++) expect(modelOf(await send())).toBe('fake-a');
      expect(await calls('fake-a')).toBeLessThanOrEqual(11);
      const { attempts } = await saved();
      expect(new Set(attempts.filter((a: any) => a.status === 'error').map((a: any) => a.server))).toEqual(new Set([urls['fake-a']]));
    }, 20_000);
  });

  it('lists the models for an app', async () => {
    const list = await fetch(`${url}/v1/models`, { headers: { authorization: `Bearer ${main.key}` } });
    expect(((await list.json()) as any).data.map((model: any) => model.id)).toEqual(['auto', 'fake-a', 'fake-b', 'local-4b', 'local-9b']);
    expect((await fetch(`${url}/v1/models`)).status).toBe(401);
  });

  it('saves a request for an unknown model, without its name in the metrics', async () => {
    expect((await send({ model: 'made-up' })).status).toBe(404);
    expect((await saved()).requests[0]).toMatchObject({ error_type: 'invalid_request', final_model_id: null });
    expect(await app.get(MetricsService).read()).not.toContain('made-up');
  });

  it('reports metrics that match the log', async () => {
    const named = await newApp({ name: 'metrics-app' });
    const key = named.key;
    await send({ temperature: 0 }, { key });
    await send({ temperature: 0 }, { key });
    await (await send({ stream: true }, { key })).text();
    await control('fake-a', { rate500: 1 });
    await send({}, { key });
    const text = await app.get(MetricsService).read();
    const { requests } = await saved();
    const cost = requests.reduce((sum: number, row: any) => sum + Number(row.estimated_cost), 0);
    const value = (start: string) => Number(text.split('\n').find((line) => line.startsWith(start))?.split(' ').at(-1));
    expect(value('gateway_estimated_cost_total{app="metrics-app"}')).toBeCloseTo(cost, 9);
    expect(value('gateway_fallback_total{from="fake-a",reason="server_error",to="fake-b"}')).toBeGreaterThanOrEqual(1);
    expect(value('gateway_cache_total{result="hit"}')).toBeGreaterThanOrEqual(1);
    expect(value('gateway_first_token_seconds_count{model="fake-a"}')).toBeGreaterThanOrEqual(1);
    expect(value(`gateway_breaker_state{model="fake-a",server="${urls['fake-a']}"}`)).toBe(0);
    expect(value('gateway_request_duration_seconds_bucket{le="60",model="fake-a",status="success"}')).toBeGreaterThanOrEqual(3);

    vi.spyOn(app.get(RedisService), 'run').mockRejectedValue(new Error('Redis is down'));
    expect(await app.get(MetricsService).read()).toContain('gateway_queue_depth{');
  });

  it('counts cache hits apart from the model', async () => {
    const count = async (metric: string, model: string) => {
      const line = (await app.get(MetricsService).read())
        .split('\n')
        .find((text) => text.startsWith(`${metric}_count{model="${model}"`));
      return Number(line?.split(' ').at(-1) ?? 0);
    };
    const all = () =>
      Promise.all(
        ['gateway_request_duration_seconds', 'gateway_first_token_seconds'].flatMap((metric) => [
          count(metric, 'fake-a'),
          count(metric, 'cache'),
        ]),
      );
    const before = await all();
    for (let i = 0; i < 2; i++) await (await send({ temperature: 0, stream: true })).text();
    expect((await all()).map((value, i) => value - before[i])).toEqual([1, 1, 1, 1]);
  });

  it('joins and splits streams with tool calls and thinking', () => {
    const piece = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({ id: 'x', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] });
    const whole = joinChunks([
      piece({ role: 'assistant', content: '' }),
      piece({ reasoning: 'Let me ' }),
      piece({ reasoning: 'look.' }),
      piece({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'find', arguments: '' } }] }),
      piece({ tool_calls: [{ index: 0, function: { arguments: '{"id"' } }] }),
      piece({ tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'send', arguments: '{}' } }] }),
      piece({ tool_calls: [{ index: 0, function: { arguments: ':4}' } }] }),
      piece({}, 'tool_calls'),
    ]);
    expect(whole.choices[0]).toEqual({
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: '',
        reasoning: 'Let me look.',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'find', arguments: '{"id":4}' } },
          { id: 'c2', type: 'function', function: { name: 'send', arguments: '{}' } },
        ],
      },
    });
    expect(joinChunks(splitIntoChunks(whole))).toEqual(whole);
  });
});
