import { setTimeout as sleep } from 'node:timers/promises';
import { ask, controlFakeA, newKey, resetFakeA } from './client.ts';

/** Steady traffic while the first model goes down and comes back. Watch it on the dashboard. */
const PER_SECOND = 50;
const OFF_AT = 20;
const ON_AT = 45;
// The breaker tries a paused model again after 20 seconds.
const END = 75;

const key = await newKey({ requests_per_min: 1_000_000, tokens_per_min: 1_000_000_000, monthly_budget: 1000 });
await resetFakeA();
await controlFakeA({ delayMs: 100 });

let second = { sent: 0, ok: 0, models: {} as Record<string, number> };
const total = { sent: 0, ok: 0 };
const pending = new Set<Promise<void>>();

async function one() {
  const reply = await ask(key, 'Classify: my order is late').catch(() => null);
  second.sent++;
  total.sent++;
  if (reply?.status !== 200) return;
  second.ok++;
  total.ok++;
  second.models[reply.model!] = (second.models[reply.model!] ?? 0) + 1;
}

const start = performance.now();
try {
  for (let i = 0; i < END * PER_SECOND; i++) {
    await sleep(Math.max(0, start + (i * 1000) / PER_SECOND - performance.now()));
    if (i === OFF_AT * PER_SECOND) {
      await controlFakeA({ down: true });
      console.log('--- fake-a is now OFF ---');
    }
    if (i === ON_AT * PER_SECOND) {
      await controlFakeA({ down: false });
      console.log('--- fake-a is back ON ---');
    }
    const request = one().finally(() => pending.delete(request));
    pending.add(request);
    if ((i + 1) % PER_SECOND === 0) {
      const models = Object.entries(second.models).map(([name, n]) => `${name} ${n}`).join(', ');
      console.log(`${String((i + 1) / PER_SECOND).padStart(3)} s  ${second.ok}/${second.sent} succeeded  ${models}`);
      second = { sent: 0, ok: 0, models: {} };
    }
  }
  await Promise.all(pending);
} finally {
  await resetFakeA();
}
console.log(`${total.ok} of ${total.sent} requests succeeded`);
