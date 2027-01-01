import { setTimeout as sleep } from 'node:timers/promises';
import { burst, latency, percentile, round, steady, summarise, type Sample, type Target } from './generator.ts';
import { startFakes, startStack } from './stack.ts';

/** The rate used for both the outage and the added delay, so the two numbers can be quoted together. */
const RATE = Number(process.env.LOAD_RPS ?? 200);
const MODEL_DELAY_MS = 100;

const ask = (model: string, text: string, extra: object = {}) => ({
  model,
  max_tokens: 50,
  messages: [{ role: 'user', content: text }],
  ...extra,
});
const between = (samples: Sample[], from: number, to: number) => samples.filter((s) => s.at >= from && s.at < to);

/** Checks the test tool itself: can it send this fast without falling behind? */
async function generator() {
  const fakes = await startFakes();
  try {
    await fakes.control('fake-a', { delayMs: MODEL_DELAY_MS });
    const target = { url: fakes.url('fake-a'), body: ask('fake-a', 'hi') };
    await steady(100, 2, () => target);
    const steps = [];
    for (const rps of [200, 400, 800, 1200]) {
      steps.push({ rps, ...summarise(await steady(rps, 5, () => target)) });
      await sleep(500);
    }
    return { config: { modelDelayMs: MODEL_DELAY_MS, gateways: 0 }, steps };
  } finally {
    await fakes.stop();
  }
}

/** Raises the rate step by step to see where one gateway starts to slow down. */
async function ramp() {
  const stack = await startStack();
  try {
    await stack.fakes.control('fake-a', { delayMs: MODEL_DELAY_MS });
    const { key } = await stack.newApp();
    const target = { url: stack.urls[0], key, body: ask('fake-a', 'hi') };
    await steady(50, 3, () => target);
    const steps = [];
    for (const rps of [100, 200, 300, 400, 600, 800]) {
      const samples = await steady(rps, 7, () => target);
      // The first 2 seconds of each step open new connections.
      steps.push({ rps, ...summarise(between(samples, 2000, Infinity)) });
      await sleep(1000);
    }
    return { config: { gateways: 1, slots: 1000, modelDelayMs: MODEL_DELAY_MS }, steps };
  } finally {
    await stack.stop();
  }
}

/** Takes turns between calling the model directly and through the gateway, so both see the same conditions. */
async function overhead() {
  const stack = await startStack();
  try {
    await stack.fakes.control('fake-a', { delayMs: MODEL_DELAY_MS });
    const { key } = await stack.newApp();
    const body = ask('fake-a', 'hi');
    const targets: Record<'direct' | 'gateway', Target> = {
      direct: { url: stack.fakes.url('fake-a'), body },
      gateway: { url: stack.urls[0], key, body },
    };
    await steady(RATE, 5, () => targets.gateway);
    const all: Record<'direct' | 'gateway', Sample[]> = { direct: [], gateway: [] };
    const rounds = [];
    for (let i = 0; i < 4; i++) {
      const p95 = { direct: 0, gateway: 0 };
      for (const way of i % 2 ? (['gateway', 'direct'] as const) : (['direct', 'gateway'] as const)) {
        const samples = between(await steady(RATE, 7, () => targets[way]), 2000, Infinity);
        all[way].push(...samples);
        p95[way] = percentile(samples.map((s) => s.ms), 0.95)!;
        await sleep(500);
      }
      rounds.push({ ...p95, addedP95Ms: round(p95.gateway - p95.direct) });
    }
    const direct = summarise(all.direct);
    const gateway = summarise(all.gateway);
    return {
      config: { gateways: 1, slots: 1000, modelDelayMs: MODEL_DELAY_MS, rps: RATE },
      direct,
      gateway,
      addedP50Ms: round(gateway.okMs.p50! - direct.okMs.p50!),
      addedP95Ms: round(gateway.okMs.p95! - direct.okMs.p95!),
      rounds,
    };
  } finally {
    await stack.stop();
  }
}

const PHASES = { healthy: 8, down: 22, recovered: 26 };

/** Switches the first model off under steady traffic, with or without a second model to fall back to. */
async function outage(fallback: boolean) {
  const stack = await startStack({ env: fallback ? {} : { FALLBACK_MODELS: '' } });
  try {
    for (const name of ['fake-a', 'fake-b'] as const) await stack.fakes.control(name, { delayMs: MODEL_DELAY_MS });
    const { id, key } = await stack.newApp();
    const target = { url: stack.urls[0], key, body: ask('auto', 'hi') };
    await steady(50, 3, () => target);

    const { healthy, down, recovered } = PHASES;
    const start = performance.now();
    const marks = { down: 0, up: 0 };
    const at = (seconds: number) => sleep(Math.max(0, seconds * 1000 - (performance.now() - start)));
    const switching = (async () => {
      await at(healthy);
      await stack.fakes.control('fake-a', { down: true });
      marks.down = performance.now() - start;
      await at(healthy + down);
      marks.up = performance.now() - start;
      await stack.fakes.control('fake-a', { down: false });
    })();
    const samples = await steady(RATE, healthy + down + recovered, () => target);
    await switching;

    const phases = {
      healthy: between(samples, 0, marks.down),
      down: between(samples, marks.down, marks.up),
      recovered: between(samples, marks.up, Infinity),
    };
    const answeredBy = (part: Sample[]) => {
      const models: Record<string, number> = {};
      for (const s of part) if (s.status === 200) models[s.model!] = (models[s.model!] ?? 0) + 1;
      return models;
    };
    const back = phases.recovered.find((s) => s.status === 200 && s.model === 'fake-a');
    return {
      config: { gateways: 1, slots: 1000, modelDelayMs: MODEL_DELAY_MS, rps: RATE, fallback, breakerOpenMs: 20_000, seconds: PHASES },
      phases: Object.fromEntries(
        Object.entries(phases).map(([name, part]) => [name, { ...summarise(part), answeredBy: answeredBy(part) }]),
      ),
      firstModelBackAfterSeconds: back ? round((back.at - marks.up) / 1000) : null,
      logged: { expected: samples.length + 150, found: await stack.loggedRequests(id, samples.length + 150) },
    };
  } finally {
    await stack.stop();
  }
}

/** Offers 5 times more traffic than the slots can serve. */
async function overload() {
  const slots = 10;
  const delayMs = 200;
  const capacity = (slots * 1000) / delayMs;
  const stack = await startStack({ slots });
  try {
    await stack.fakes.control('fake-a', { delayMs });
    const { key } = await stack.newApp();
    const target = { url: stack.urls[0], key, body: ask('fake-a', 'hi') };
    await steady(20, 3, () => target);
    const offered = capacity * 5;
    const seconds = 25;
    const samples = await steady(offered, seconds, () => target);
    const refused = samples.filter((s) => s.status === 503);
    return {
      config: { gateways: 1, slots, modelDelayMs: delayMs, queueLimit: 20, capacityRps: capacity, offeredRps: offered, seconds },
      ...summarise(samples),
      answeredRps: round(samples.filter((s) => s.status === 200).length / seconds),
      refusedMs: latency(refused),
      peakCallsAtModel: (await stack.fakes.state('fake-a')).peakActive,
    };
  } finally {
    await stack.stop();
  }
}

/** Three gateways share one limit, one budget and one cache. Each race runs 5 times with a new app. */
async function races() {
  const stack = await startStack({ gateways: 3 });
  try {
    const url = (i: number) => stack.urls[i % stack.urls.length];
    const warm = await stack.newApp();
    await burst(60, (i) => ({ url: url(i), key: warm.key, body: ask('fake-a', 'hi') }));
    const rateLimit = [];
    const budget = [];
    const cache = [];
    for (let round_ = 0; round_ < 5; round_++) {
      const limit = 100;
      const limited = await stack.newApp({ requests_per_min: limit });
      const start = performance.now();
      const results = await burst(300, (i) => ({ url: url(i), key: limited.key, body: ask('fake-a', 'hi') }));
      const burstMs = performance.now() - start;
      rateLimit.push({
        limit,
        sent: 300,
        allowed: results.filter((s) => s.status === 200).length,
        // The limit refills evenly, so a few more are right if the burst takes a while.
        mostAllowed: limit + Math.floor((limit * burstMs) / 60_000),
        outcomes: summarise(results).outcomes,
        burstMs: round(burstMs),
      });

      await stack.fakes.control('fake-a', { completionTokens: 10_000, delayMs: 50 });
      const budgetUsd = 0.01;
      const poor = await stack.newApp({ monthly_budget: budgetUsd });
      const spending = await burst(90, (i) => ({
        url: url(i),
        key: poor.key,
        body: ask('fake-a', 'hi', { max_tokens: 4000 }),
      }));
      await stack.loggedRequests(poor.id, 90);
      const { rows } = await stack.db.query(
        'SELECT round(sum(estimated_cost) * 1e9)::bigint::text AS nano FROM requests WHERE app_id = $1',
        [poor.id],
      );
      const spentUsd = Number(rows[0].nano) / 1e9;
      budget.push({
        budgetUsd,
        sent: 90,
        outcomes: summarise(spending).outcomes,
        spentUsd,
        overspentUsd: Math.max(0, round(spentUsd - budgetUsd, 9)),
      });

      await stack.fakes.reset('fake-a');
      await stack.fakes.control('fake-a', { delayMs: 300 });
      const same = await stack.newApp();
      const identical = await burst(500, (i) => ({
        url: url(i),
        key: same.key,
        body: ask('fake-a', 'same question', { temperature: 0 }),
      }));
      cache.push({
        sent: 500,
        modelCalls: (await stack.fakes.state('fake-a')).calls,
        hits: identical.filter((s) => s.cache === 'hit').length,
        outcomes: summarise(identical).outcomes,
      });
      await stack.fakes.reset('fake-a');
    }
    return { config: { gateways: 3, slots: 1000 }, rateLimit, budget, cache };
  } finally {
    await stack.stop();
  }
}

/** One in five answers is broken JSON. The same traffic goes directly to the model for comparison. */
async function brokenJson() {
  const stack = await startStack();
  try {
    for (const name of ['fake-a', 'fake-b'] as const) await stack.fakes.control(name, { rateBrokenJson: 0.2, delayMs: 50 });
    const { key } = await stack.newApp();
    const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
    const body = ask('auto', 'hi', {
      response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } },
    });
    // Checked here on its own, without the gateway's code.
    const valid = (s: Sample) => {
      try {
        return s.status === 200 && typeof JSON.parse(s.content!).answer === 'string';
      } catch {
        return false;
      }
    };
    const result = (samples: Sample[]) => {
      const good = samples.filter(valid).length;
      const answered = samples.filter((s) => s.status === 200).length;
      return {
        ...summarise(samples),
        validAnswers: good,
        validPercent: round((100 * good) / samples.length, 2),
        brokenAnswersReturned: answered - good,
      };
    };
    const direct = result(await steady(100, 20, () => ({ url: stack.fakes.url('fake-a'), body })));
    const gateway = result(await steady(100, 20, () => ({ url: stack.urls[0], key, body })));
    return { config: { gateways: 1, slots: 1000, modelDelayMs: 50, rateBrokenJson: 0.2, rps: 100 }, direct, gateway };
  } finally {
    await stack.stop();
  }
}

export const scenarios: Record<string, () => Promise<object>> = {
  generator,
  ramp,
  overhead,
  'outage-with-fallback': () => outage(true),
  'outage-without-fallback': () => outage(false),
  overload,
  races,
  'broken-json': brokenJson,
};
