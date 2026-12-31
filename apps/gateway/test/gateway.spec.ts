import 'reflect-metadata';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { buildFakeProvider } from 'fake-provider';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app.js';
import { databaseOptions } from '../src/db/options.js';
import { UsageService } from '../src/usage/usage.service.js';

const serverUrl = process.env.DATABASE_URL;
if (!serverUrl) throw new Error('Set DATABASE_URL to run these tests');

// Uses its own database, so your data is never touched.
const dbName = `gateway_test_${randomUUID().replaceAll('-', '')}`;
const testUrl = new URL(serverUrl);
testUrl.pathname = `/${dbName}`;

async function onServer(sql: string) {
  const client = new Client({ connectionString: serverUrl });
  await client.connect();
  await client.query(sql).finally(() => client.end());
}

const SECRET = 'my order 4417 is late';
const messages = [{ role: 'user', content: SECRET }];

describe('gateway', () => {
  const fake = buildFakeProvider('fake-a');
  let app: NestFastifyApplication;
  let db: DataSource;

  beforeAll(async () => {
    await onServer(`CREATE DATABASE ${dbName}`);
    db = await new DataSource(databaseOptions(testUrl.href)).initialize();
    await db.runMigrations();
    const fakeUrl = await fake.listen({ port: 0, host: '127.0.0.1' });
    await db.query(`UPDATE models SET base_url = $1 WHERE provider = 'fake'`, [fakeUrl]);
    app = await createApp({ databaseUrl: testUrl.href, port: 0, defaultModel: 'fake-a', providerTimeoutMs: 300 });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
    await fake.close();
    await db?.destroy();
    await onServer(`DROP DATABASE IF EXISTS ${dbName}`);
  });

  beforeEach(async () => {
    await fake.inject({ method: 'POST', url: '/control/reset' });
    await db.query('TRUNCATE requests, attempts');
  });

  const control = (payload: object) => fake.inject({ method: 'POST', url: '/control', payload });
  const chat = (payload: object | string) =>
    app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      payload,
    });
  const rows = async () => {
    await app.get(UsageService).flush();
    return db.query(`
      SELECT r.*, a.status AS attempt_status, a.error_type, a.attempt_no
      FROM requests r JOIN attempts a ON a.request_id = r.id`);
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
      final_model_id: null,
    });
  });

  it.each([
    ['invalid JSON', '{"model":', 400],
    ['no messages', { model: 'fake-a' }, 400],
    ['streaming', { model: 'fake-a', messages, stream: true }, 400],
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
});
