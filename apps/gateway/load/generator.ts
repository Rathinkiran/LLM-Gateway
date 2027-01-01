import { setTimeout as sleep } from 'node:timers/promises';
import { Agent, request } from 'undici';

export interface Sample {
  /** When the request was due, in ms from the start of the run. */
  at: number;
  /** How late the generator sent it. */
  late: number;
  /** From when it was due until the whole answer arrived, so a slow generator cannot hide delays. */
  ms: number;
  /** 0 if no HTTP answer arrived. */
  status: number;
  code?: string;
  model?: string;
  fallback?: boolean;
  cache?: string;
  content?: string;
}

export interface Target {
  url: string;
  key?: string;
  body: object;
}

const agent = new Agent({ headersTimeout: 90_000, bodyTimeout: 90_000 });

/** Sends one request. A failed connection is a result too, and is never thrown away. */
export async function send({ url, key, body }: Target, at = 0, start = performance.now()): Promise<Sample> {
  const due = start + at;
  const late = performance.now() - due;
  try {
    const res = await request(`${url}/v1/chat/completions`, {
      method: 'POST',
      dispatcher: agent,
      headers: { 'content-type': 'application/json', ...(key && { authorization: `Bearer ${key}` }) },
      body: JSON.stringify(body),
    });
    const answer = (await res.body.json()) as any;
    return {
      at,
      late,
      ms: performance.now() - due,
      status: res.statusCode,
      code: answer.error?.code,
      model: res.headers['x-gateway-model'] as string | undefined,
      fallback: res.headers['x-gateway-fallback'] === 'true',
      cache: res.headers['x-gateway-cache'] as string | undefined,
      content: answer.choices?.[0]?.message?.content,
    };
  } catch (error) {
    return { at, late, ms: performance.now() - due, status: 0, code: (error as { code?: string }).code ?? 'client_error' };
  }
}

/** Sends at a fixed rate, whether or not earlier requests have finished, like real users do. */
export async function steady(rps: number, seconds: number, target: (i: number) => Target): Promise<Sample[]> {
  const count = Math.round(rps * seconds);
  const sent: Promise<Sample>[] = [];
  const start = performance.now() + 50;
  while (sent.length < count) {
    const due = Math.min(count, Math.floor(((performance.now() - start) / 1000) * rps) + 1);
    while (sent.length < due) sent.push(send(target(sent.length), (sent.length * 1000) / rps, start));
    await sleep(1);
  }
  return Promise.all(sent);
}

/** Sends everything at the same moment. */
export const burst = (count: number, target: (i: number) => Target): Promise<Sample[]> => {
  const start = performance.now();
  return Promise.all(Array.from({ length: count }, (_, i) => send(target(i), 0, start)));
};

export function percentile(values: number[], share: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)]);
}

export const round = (value: number, digits = 1) => Number(value.toFixed(digits));

export function summarise(samples: Sample[]) {
  const ok = samples.filter((s) => s.status === 200);
  const outcomes: Record<string, number> = {};
  for (const s of samples) {
    const name = s.status === 200 ? 'ok' : `${s.status || 'no answer'} ${s.code ?? ''}`.trim();
    outcomes[name] = (outcomes[name] ?? 0) + 1;
  }
  return {
    sent: samples.length,
    successPercent: round((100 * ok.length) / samples.length, 2),
    outcomes,
    okMs: latency(ok),
    generatorLateP95Ms: percentile(samples.map((s) => s.late), 0.95),
  };
}

export const latency = (samples: Sample[]) => {
  const ms = samples.map((s) => s.ms);
  return { p50: percentile(ms, 0.5), p95: percentile(ms, 0.95), p99: percentile(ms, 0.99), max: percentile(ms, 1) };
};
