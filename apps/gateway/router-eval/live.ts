/**
 * Sends some questions of the final set through a running gateway that uses the two local models for "auto". Checks that
 * it makes the same choices as the saved test, and measures the real time. It does not mark the answers again.
 *
 *   GATEWAY_URL=http://127.0.0.1:3100 GATEWAY_KEY=... node router-eval/live.ts <models Ollama keeps loaded> [questions]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Prompt } from './grade.ts';

const loaded = process.argv[2];
if (!loaded) throw new Error('Say how many models Ollama keeps loaded');
const { GATEWAY_URL: url, GATEWAY_KEY: key } = process.env;
if (!url || !key) throw new Error('Set GATEWAY_URL and GATEWAY_KEY');
const read = <T>(name: string): T[] =>
  readFileSync(new URL(`./data/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const { minLogprob } = JSON.parse(readFileSync(new URL('./final-settings.json', import.meta.url), 'utf8'));
const firsts = new Map(read<{ id: string; logprob: number }>('final-first-qwen3.5-4b.jsonl').map((f) => [f.id, f.logprob]));
const prompts = read<Prompt>('final-prompts.jsonl').slice(0, Number(process.argv[3] ?? 30));

async function ask(model: string, text: string) {
  const start = performance.now();
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'cache-control': 'no-store' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: text }],
      reasoning_effort: 'none',
      temperature: 0,
      seed: 1,
      max_tokens: 400,
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`${res.status} ${body}`);
  return { model: res.headers.get('x-gateway-model'), fallback: res.headers.get('x-gateway-fallback'), ms: performance.now() - start };
}

const seconds: Record<string, number> = {};
let same = 0;
let large = 0;
for (const model of ['local-4b', 'local-9b', 'auto']) {
  await ask(model, 'hi'); // Loads the model, so that is not part of the time.
  let total = 0;
  for (const prompt of prompts) {
    const reply = await ask(model, prompt.text);
    total += reply.ms;
    if (model !== 'auto') continue;
    const expected = firsts.get(prompt.id)! < minLogprob ? 'local-9b' : 'local-4b';
    large += Number(reply.model === 'local-9b');
    if (reply.model === expected && reply.fallback === 'false') same++;
    else console.log(`${prompt.id}: expected ${expected}, got ${reply.model}, fallback ${reply.fallback}`);
  }
  seconds[model] = Number((total / prompts.length / 1000).toFixed(2));
  console.log(`${model}: ${seconds[model]} s each`);
}
const file = new URL('../../../results/router-live.json', import.meta.url);
const results = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { scenario: 'router-live' };
results[`modelsLoaded${loaded}`] = {
  finishedAt: new Date().toISOString(),
  questions: prompts.length,
  sameChoice: same,
  sentToLarge: large,
  meanSeconds: seconds,
};
writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
console.log(results);
