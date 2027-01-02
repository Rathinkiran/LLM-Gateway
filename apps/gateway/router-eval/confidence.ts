/**
 * Can the first token of a small model's answer tell which prompts need the large model? If the small model is not sure
 * of it, the small model is stopped there and the large one answers. Uses only the prompts for learning.
 *
 *   confidence.ts first <model>    saves how sure a small model is of its first token, and how long that took
 *   confidence.ts report           compares every way of choosing. Needs the full answers from collect.ts too
 *
 *   confidence.ts lock             saves the cut-off for the final test, from the prompts for learning
 *   confidence.ts final            scores the final set once with that cut-off, and saves results/router-confidence.json
 *
 * With ROUTER_SET=final, "first" uses the final set.
 *
 * Ollama 0.35 returns the logprob of the first token only, also for long answers and streams.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { HARD_SCORE, scoreRequest } from '../src/router/score.ts';
import type { Answer, Prompt } from './grade.ts';

const DATA = new URL('./data/', import.meta.url);
const LARGE = 'qwen3.5:9b';
const SMALL = ['qwen3.5:0.8b', 'qwen3.5:4b'];
const SHARES = [0.1, 0.2, 0.3, 0.4, 0.6, 0.8];

interface First {
  id: string;
  logprob: number;
  ms: number;
}

const safe = (model: string) => model.replaceAll(/[^\w.]/g, '-');
const lines = <T>(name: string): T[] => {
  const file = new URL(name, DATA);
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const byId = <T extends { id: string }>(items: T[]) => new Map(items.map((item) => [item.id, item]));
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const points = (value: number) => Number((100 * value).toFixed(1));
const prompts = lines<Prompt>('prompts.jsonl').filter((prompt) => !prompt.hidden);

/** The cut-off that sent this share of the learning prompts to the large model. */
const FINAL_MODEL = 'qwen3.5:4b';
const FINAL_SHARE = 0.4;
const LOCK = new URL('./final-settings.json', import.meta.url);
const RESULTS = new URL('../../../results/', import.meta.url);
const FINAL = process.env.ROUTER_SET === 'final';
const usesRules = (p: Prompt) =>
  scoreRequest({ model: 'auto', max_tokens: 400, messages: [{ role: 'user', content: p.text }] }).score >= HARD_SCORE;

async function first(model: string) {
  const ask = async (text: string) => {
    const start = performance.now();
    const res = await fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST',
      signal: AbortSignal.timeout(180_000),
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        logprobs: true,
        messages: [{ role: 'user', content: text }],
        options: { temperature: 0, num_predict: 1, seed: 1 },
      }),
    });
    const body = (await res.json()) as any;
    if (!res.ok || body.error || body.logprobs?.length !== 1) throw new Error(body.error ?? 'No single logprob in the reply');
    return { logprob: body.logprobs[0].logprob as number, ms: Math.round(performance.now() - start) };
  };
  await ask('hi'); // Loads the model, so that is not part of the first time.
  const rows: First[] = [];
  for (const prompt of FINAL ? lines<Prompt>('final-prompts.jsonl') : prompts) rows.push({ id: prompt.id, ...(await ask(prompt.text)) });
  writeFileSync(new URL(`${FINAL ? 'final-' : ''}first-${safe(model)}.jsonl`, DATA), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  console.log(`${model}: ${rows.length} first tokens, ${mean(rows.map((r) => r.ms)).toFixed(0)} ms each`);
}

/** The value of `gain` for the prompts themselves, and its 95% range from drawing the prompts again. */
function withRange(count: number, gain: (picks: number[]) => number) {
  let seed = 1;
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const all = Array.from({ length: 5000 }, () => gain(Array.from({ length: count }, () => Math.floor(next() * count)))).sort((a, b) => a - b);
  return `${points(gain(Array.from({ length: count }, (_, i) => i)))} (${points(all[125])} to ${points(all[4874])})`;
}

function report() {
  const need = <T extends { id: string }>(name: string) => {
    const items = byId(lines<T>(name));
    const missing = prompts.find((p) => !items.has(p.id));
    if (missing) throw new Error(`${name} has no ${missing.id}`);
    return prompts.map((p) => items.get(p.id)!);
  };
  const large = need<Answer>(`answers-${safe(LARGE)}.jsonl`);
  const show = (name: string, right: number, seconds: number, extra = '') =>
    console.log(`${name.padEnd(34)} ${String(points(right)).padStart(5)}% right  ${seconds.toFixed(2)} s  ${extra}`);
  const rightOf = (answers: Answer[]) => mean(answers.map((a) => Number(a.correct)));
  const timeOf = (answers: Answer[]) => mean(answers.map((a) => a.ms)) / 1000;

  for (const model of SMALL) show(`always ${model}`, rightOf(need(`answers-${safe(model)}.jsonl`)), timeOf(need(`answers-${safe(model)}.jsonl`)));
  show(`always ${LARGE}`, rightOf(large), timeOf(large));
  for (const model of SMALL) {
    const small = need<Answer>(`answers-${safe(model)}.jsonl`);
    const firsts = need<First>(`first-${safe(model)}.jsonl`);
    const gain = large.map((l, i) => Number(l.correct) - Number(small[i].correct));
    const rules = prompts.map(usesRules);
    const ruled = prompts.map((_, i) => (rules[i] ? large[i] : small[i]));
    console.log(`\n${model} -> ${LARGE}: ${gain.filter((g) => g > 0).length} of ${prompts.length} need the large model`);
    show(`  keyword rules, ${points(mean(rules.map(Number)))}% large`, rightOf(ruled), timeOf(ruled));

    const ranked = firsts.map((f, i) => ({ i, sure: f.logprob })).sort((a, b) => a.sure - b.sure);
    const used = SHARES.map((share) => {
      const chosen = new Set(ranked.slice(0, Math.round(share * prompts.length)).map(({ i }) => i));
      return prompts.map((_, i) => Number(chosen.has(i)));
    });
    const overRandom = (u: number[]) =>
      withRange(prompts.length, (picks) => mean(picks.map((i) => u[i] * gain[i])) - mean(picks.map((i) => u[i])) * mean(picks.map((i) => gain[i])));
    /** Against a random choice with the same share within every topic. Above zero means it knows more than the topic. */
    const overTopic = (u: number[]) =>
      withRange(prompts.length, (picks) => {
        const topics = Object.groupBy(picks, (i) => prompts[i].source);
        return Object.values(topics).reduce((sum, part) => {
          const [share, average] = [mean(part!.map((i) => u[i])), mean(part!.map((i) => gain[i]))];
          return sum + part!.reduce((s, i) => s + u[i] * gain[i], 0) - part!.length * share * average;
        }, 0) / picks.length;
      });
    const average = prompts.map((_, i) => mean(used.map((u) => u[i])));
    console.log(`  first token, all shares: over random ${overRandom(average)}, over topic ${overTopic(average)}`);
    SHARES.forEach((share, s) => {
      const u = used[s];
      const right = mean(prompts.map((_, i) => Number((u[i] ? large[i] : small[i]).correct)));
      // An unsure prompt costs the small model's first token and then the whole large answer.
      const seconds = mean(prompts.map((_, i) => (u[i] ? firsts[i].ms + large[i].ms : small[i].ms))) / 1000;
      show(`  first token, ${100 * share}% large`, right, seconds, `over random ${overRandom(u)}, over topic ${overTopic(u)}`);
    });
  }
}

function lock() {
  if (existsSync(LOCK)) throw new Error('The settings are already locked');
  const sure = lines<First>(`first-${safe(FINAL_MODEL)}.jsonl`).map((f) => f.logprob).sort((a, b) => a - b);
  const settings = { small: FINAL_MODEL, large: LARGE, minLogprob: sure[Math.round(FINAL_SHARE * sure.length)], learnedFrom: sure.length };
  writeFileSync(LOCK, `${JSON.stringify(settings, null, 2)}\n`);
  console.log(settings);
}

function final() {
  const settings = JSON.parse(readFileSync(LOCK, 'utf8')) as { minLogprob: number };
  const cases = lines<Prompt>('final-prompts.jsonl');
  const need = <T extends { id: string }>(name: string) => {
    const items = byId(lines<T>(name));
    if (!cases.length || cases.some((c) => !items.has(c.id))) throw new Error(`${name} is not complete`);
    return cases.map((c) => items.get(c.id)!);
  };
  const small = need<Answer>(`final-answers-${safe(FINAL_MODEL)}.jsonl`);
  const large = need<Answer>(`final-answers-${safe(LARGE)}.jsonl`);
  const firsts = need<First>(`final-first-${safe(FINAL_MODEL)}.jsonl`);
  const ways = {
    alwaysSmall: cases.map(() => false),
    alwaysLarge: cases.map(() => true),
    keywordRules: cases.map(usesRules),
    firstToken: firsts.map((f) => f.logprob < settings.minLogprob),
  };
  const right = (way: boolean[], i: number) => Number((way[i] ? large[i] : small[i]).correct);
  const gain = (i: number) => Number(large[i].correct) - Number(small[i].correct);
  const overRandom = (way: boolean[]) =>
    withRange(cases.length, (picks) => mean(picks.map((i) => Number(way[i]) * gain(i))) - mean(picks.map((i) => Number(way[i]))) * mean(picks.map(gain)));
  const minus = (a: boolean[], b: boolean[]) => withRange(cases.length, (picks) => mean(picks.map((i) => right(a, i) - right(b, i))));
  const result = {
    scenario: 'router-confidence',
    finishedAt: new Date().toISOString(),
    settings,
    questions: cases.length,
    needLarge: cases.filter((_, i) => gain(i) > 0).length,
    strategies: Object.fromEntries(
      Object.entries(ways).map(([name, way]) => [
        name,
        {
          correctPercent: points(mean(cases.map((_, i) => right(way, i)))),
          largeModelPercent: points(mean(way.map(Number))),
          // Both models loaded. Swapping them in and out of memory would add to this.
          estimatedSeconds: Number(
            (mean(cases.map((_, i) => (way[i] ? large[i].ms + (name === 'firstToken' ? firsts[i].ms : 0) : small[i].ms))) / 1000).toFixed(2),
          ),
        },
      ]),
    ),
    points95: {
      firstTokenOverRandom: overRandom(ways.firstToken),
      firstTokenMinusRules: minus(ways.firstToken, ways.keywordRules),
      firstTokenMinusLarge: minus(ways.firstToken, ways.alwaysLarge),
      rulesOverRandom: overRandom(ways.keywordRules),
    },
    bySource: Object.fromEntries(
      Object.entries(Object.groupBy(cases.map((_, i) => i), (i) => cases[i].source)).map(([source, part]) => [
        source,
        {
          questions: part!.length,
          small: points(mean(part!.map((i) => Number(small[i].correct)))),
          large: points(mean(part!.map((i) => Number(large[i].correct)))),
          firstToken: points(mean(part!.map((i) => right(ways.firstToken, i)))),
          sentToLarge: points(mean(part!.map((i) => Number(ways.firstToken[i])))),
        },
      ]),
    ),
  };
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(new URL('router-confidence.json', RESULTS), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
}

const [command, model] = process.argv.slice(2);
if (command === 'first' && model) await first(model);
else if (command === 'report') report();
else if (command === 'lock') lock();
else if (command === 'final') final();
else console.error('Usage: confidence.ts first <model> | report | lock | final');
