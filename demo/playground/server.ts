import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * Serves the playground page and passes its questions on to the gateway.
 * The app key stays here, so the browser never sees it.
 */
const ADMIN_KEY = process.env.ADMIN_API_KEY!;
const OLLAMA = process.env.OLLAMA_URL!;
/** Small model first. Both gateways share their keys, limits and data. */
const SETS = {
  fake: { gateway: process.env.GATEWAY_URL!, models: ['fake-a', 'fake-b'] },
  real: { gateway: process.env.LOCAL_GATEWAY_URL!, models: ['local-4b', 'local-9b'] },
};
const OLLAMA_MODELS = ['qwen3.5:4b', 'qwen3.5:9b'];
const FAKES: Record<string, string> = { 'fake-a': process.env.FAKE_A_URL!, 'fake-b': process.env.FAKE_B_URL! };
const PASSED_ON = ['x-gateway-model', 'x-gateway-fallback', 'x-gateway-cache', 'x-gateway-reason'];

let key: Promise<string> | undefined;

async function newKey(): Promise<string> {
  const post = async (path: string, body: object) => {
    const res = await fetch(`${SETS.fake.gateway}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`The gateway answered ${res.status}`);
    return (await res.json()) as any;
  };
  const app = await post('/admin/apps', { name: 'playground', monthly_budget: 5 });
  return (await post(`/admin/apps/${app.id}/keys`, {})).key;
}

class BadRequest extends Error {}

async function readBody(req: IncomingMessage): Promise<any> {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 100_000) throw new BadRequest('The question is too long');
  }
  try {
    return JSON.parse(text) ?? {};
  } catch {
    throw new BadRequest('Not valid JSON');
  }
}

function json(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

async function ask(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { set, model, prompt, cache } = await readBody(req);
  const chosen = Object.hasOwn(SETS, set) ? SETS[set as keyof typeof SETS] : undefined;
  if (!chosen || (model !== 'auto' && !chosen.models.includes(model))) throw new BadRequest('Unknown model');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new BadRequest('Write a question first');

  // If the page stops waiting, the gateway stops the model too.
  const gone = new AbortController();
  res.once('close', () => gone.abort());
  const send = async () => {
    key ??= newKey();
    key.catch(() => (key = undefined));
    return fetch(`${chosen.gateway}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await key}`,
        ...(cache === 'true' || cache === 'similar' ? { 'x-gateway-cache': cache } : { 'cache-control': 'no-store' }),
      },
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 400,
        // Without thinking, the gateway can check how sure the small model is of its first word.
        ...(set === 'real' && { reasoning_effort: 'none' }),
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: gone.signal,
    });
  };
  let answer = await send();
  if (answer.status === 401) {
    // The database was replaced since this key was made.
    key = undefined;
    answer = await send();
  }
  const headers: Record<string, string> = { 'content-type': answer.headers.get('content-type') ?? 'application/json' };
  for (const name of PASSED_ON) {
    const value = answer.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  res.writeHead(answer.status, headers);
  await pipeline(Readable.fromWeb(answer.body as any), res);
}

async function status(res: ServerResponse): Promise<void> {
  const down = Object.fromEntries(
    await Promise.all(
      Object.entries(FAKES).map(async ([name, url]) => {
        const state = (await (await fetch(`${url}/control`)).json()) as any;
        return [name, state.behaviour.down];
      }),
    ),
  );
  const tags = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(1500) })
    .then((r) => r.json() as any)
    .catch(() => null);
  const have = tags?.models?.map((m: any) => m.name) ?? [];
  json(res, 200, { down, ollama: tags !== null, missing: tags ? OLLAMA_MODELS.filter((name) => !have.includes(name)) : [] });
}

async function switchModel(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { model, down } = await readBody(req);
  if (!Object.hasOwn(FAKES, model) || typeof down !== 'boolean') throw new BadRequest('Unknown model');
  const changed = await fetch(`${FAKES[model]}/control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ down }),
  });
  if (!changed.ok) throw new Error('The fake model did not accept the change');
  await status(res);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Other websites open in the same browser must not be able to use this page's server.
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (host !== 'localhost' && host !== '127.0.0.1') return json(res, 403, { error: { message: 'Open this page on localhost' } });
  const route = `${req.method} ${req.url?.split('?')[0]}`;
  if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) {
    return json(res, 415, { error: { message: 'Send JSON' } });
  }
  if (route === 'GET /') {
    const page = await readFile(new URL('index.html', import.meta.url));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }).end(page);
  } else if (route === 'GET /api/status') await status(res);
  else if (route === 'POST /api/ask') await ask(req, res);
  else if (route === 'POST /api/switch') await switchModel(req, res);
  else json(res, 404, { error: { message: 'Not found' } });
}

const server = createServer((req, res) => {
  handle(req, res).catch((error: Error) => {
    if (res.destroyed) return;
    if (res.headersSent) return void res.destroy();
    const bad = error instanceof BadRequest;
    if (!bad) console.error(error);
    json(res, bad ? 400 : 502, { error: { message: bad ? error.message : 'The gateway cannot be reached. Is it running?' } });
  });
});
server.listen(3002, '0.0.0.0', () => console.log('Playground on port 3002'));
