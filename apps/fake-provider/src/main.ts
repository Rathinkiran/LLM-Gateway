import { buildFakeProvider } from './server.js';

const port = Number(process.env.FAKE_PROVIDER_PORT ?? 4001);
const name = process.env.FAKE_PROVIDER_NAME ?? 'fake-a';

const app = buildFakeProvider(name);
await app.listen({ port, host: '127.0.0.1' });
console.log(`${name} listening on http://127.0.0.1:${port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.close());
}
