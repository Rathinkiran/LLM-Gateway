import { buildFakeProvider } from './server.js';

/** Two separate models, so one can be switched off while the other keeps answering. */
const servers = [
  { name: 'fake-a', port: Number(process.env.FAKE_PROVIDER_PORT ?? 4001) },
  { name: 'fake-b', port: Number(process.env.FAKE_PROVIDER_B_PORT ?? 4002) },
].map(({ name, port }) => ({ name, port, app: buildFakeProvider(name) }));

/** Inside a container this must be 0.0.0.0. */
const host = process.env.LISTEN_HOST || '127.0.0.1';
for (const { name, port, app } of servers) {
  await app.listen({ port, host });
  console.log(`${name} listening on http://${host}:${port}`);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void Promise.all(servers.map(({ app }) => app.close())));
}
