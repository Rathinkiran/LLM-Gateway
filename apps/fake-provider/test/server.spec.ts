import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildFakeProvider } from '../src/server.js';

describe('fake provider', () => {
  let app: FastifyInstance;
  beforeEach(() => void (app = buildFakeProvider('test')));
  afterEach(() => app.close());

  const control = (payload: object) => app.inject({ method: 'POST', url: '/control', payload });
  const chat = (extra: object = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...extra },
    });

  it('answers in the OpenAI shape', async () => {
    const res = await chat();
    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0].message.content).toBe('Fake answer from test');
    expect(res.json().usage.total_tokens).toBeGreaterThan(0);
  });

  it('returns 429 with Retry-After', async () => {
    await control({ rate429: 1, retryAfterSeconds: 7 });
    const res = await chat();
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('7');
  });

  it('breaks the content, not the envelope', async () => {
    await control({ rateBrokenJson: 1 });
    const res = await chat({ response_format: { type: 'json_object' } });
    expect(res.statusCode).toBe(200);
    expect(() => JSON.parse(res.json().choices[0].message.content)).toThrow();
  });

  it('returns valid JSON content when asked', async () => {
    const res = await chat({ response_format: { type: 'json_object' } });
    expect(JSON.parse(res.json().choices[0].message.content)).toHaveProperty('answer');
  });

  it('fails at roughly the configured rate', async () => {
    await control({ rate500: 0.2 });
    let failures = 0;
    for (let i = 0; i < 1000; i++) if ((await chat()).statusCode === 500) failures++;
    expect(failures).toBeGreaterThan(130);
    expect(failures).toBeLessThan(270);
  });

  it('rejects typos and impossible rates', async () => {
    expect((await control({ rate501: 1 })).statusCode).toBe(400);
    expect((await control({ rate429: 0.6, rate500: 0.6 })).statusCode).toBe(400);
  });

  it('obeys max_tokens', async () => {
    await control({ completionTokens: 100 });
    const short = (await chat({ max_tokens: 10 })).json();
    expect(short.usage.completion_tokens).toBe(10);
    expect(short.choices[0].finish_reason).toBe('length');
    expect((await chat()).json().usage.completion_tokens).toBe(100);
  });

  it('reports the most requests handled at once', async () => {
    await control({ delayMs: 30 });
    await Promise.all([chat(), chat(), chat()]);
    expect((await app.inject('/control')).json()).toMatchObject({ active: 0, peakActive: 3 });
  });

  it('resets', async () => {
    await control({ rate500: 1 });
    await chat();
    await app.inject({ method: 'POST', url: '/control/reset' });
    expect((await chat()).statusCode).toBe(200);
    expect((await app.inject('/control')).json().calls).toBe(1);
  });
});
