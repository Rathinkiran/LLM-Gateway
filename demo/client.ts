/** Talks to the gateway that "docker compose up" starts. */
const GATEWAY = 'http://127.0.0.1:3000';
const FAKE_A = 'http://127.0.0.1:4001';
// The same default as compose.yaml.
const ADMIN_KEY = process.env.ADMIN_API_KEY || 'local-demo-admin-key';

async function post(url: string, body: object, key?: string): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key && { authorization: `Bearer ${key}` }) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}: ${await res.text()}`);
  return res.json();
}

/** Creates an app and returns its key. */
export async function newKey(limits: object = {}): Promise<string> {
  const app = await post(`${GATEWAY}/admin/apps`, { name: 'demo', ...limits }, ADMIN_KEY);
  return (await post(`${GATEWAY}/admin/apps/${app.id}/keys`, {}, ADMIN_KEY)).key;
}

export async function ask(key: string, question: string, extra: object = {}) {
  const started = performance.now();
  const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: question }], ...extra }),
  });
  const body: any = await res.json();
  return {
    status: res.status,
    model: res.headers.get('x-gateway-model'),
    fallback: res.headers.get('x-gateway-fallback') === 'true',
    answer: body.choices?.[0]?.message?.content ?? body.error?.message,
    ms: Math.round(performance.now() - started),
  };
}

export const controlFakeA = (behaviour: object) => post(`${FAKE_A}/control`, behaviour);
export const resetFakeA = () => post(`${FAKE_A}/control/reset`, {});

/** Asks through the playground page's server, and returns why the model was chosen. */
export async function askPlayground(prompt: string): Promise<string | null> {
  const res = await fetch('http://127.0.0.1:3002/api/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ set: 'fake', model: 'auto', prompt }),
  });
  const text = await res.text();
  if (!res.ok || !text.includes('[DONE]')) throw new Error(`The playground answered ${res.status}: ${text}`);
  return res.headers.get('x-gateway-reason');
}
