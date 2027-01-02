/**
 * Can clues in the prompt (length, numbers, conditions, steps) tell which prompts need the large model?
 * Uses only the prompts for learning. The hidden ones are never read into the comparison.
 *
 * Every method gives each prompt a score, and the highest scores go to the large model. A method is measured by how many
 * more right answers that gives than sending the same share of prompts there at random.
 */
import { readFileSync } from 'node:fs';
import { scoreRequest } from '../src/router/score.ts';
import type { Answer, Prompt } from './grade.ts';

const DATA = new URL('./data/', import.meta.url);
const FOLDS = 5;
/** The prompts are split in this many random ways, so one lucky split cannot decide the result. */
const REPEATS = 20;
const SHARES = [0.2, 0.4, 0.6, 0.8];

const lines = <T>(name: string): T[] =>
  readFileSync(new URL(name, DATA), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const byId = <T extends { id: string }>(items: T[]) => new Map(items.map((item) => [item.id, item]));
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);
const points = (value: number) => Number((100 * value).toFixed(1));

function seeded(seed: number) {
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

const small = byId(lines<Answer>('answers-qwen3.5-4b.jsonl'));
const large = byId(lines<Answer>('answers-qwen3.5-9b.jsonl'));
const vectors = byId(lines<{ id: string; embedding: number[] }>('embeddings.jsonl'));
const cases = lines<Prompt>('prompts.jsonl')
  .filter((prompt) => !prompt.hidden)
  .map((prompt) => ({
    ...prompt,
    vector: vectors.get(prompt.id)!.embedding,
    /** 1 if only the large model was right, -1 if only the small one was. */
    gain: Number(large.get(prompt.id)!.correct) - Number(small.get(prompt.id)!.correct),
  }));
type Case = (typeof cases)[number];

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** Fast to read from any prompt, without a model. */
function clues({ text }: Case): number[] {
  const words = text.split(/\s+/);
  return [
    Math.log(text.length),
    words.length / Math.max(1, count(text, /[.?!](?:\s|$)/g)), // words per sentence
    Math.log1p(count(text, /\d+(?:\.\d+)?/g)), // numbers
    Math.log1p(count(text, /[+*/%=<>^$-]/g)), // maths signs
    Math.log1p(count(text, /\b(?:if|unless|when|while|except|not|only|both|either|neither|without)\b/gi)), // conditions
    Math.log1p(count(text, /\b(?:then|after|before|next|first|second|third|twice|half|each|every|total|remaining|more|less|than)\b/gi)), // steps
    Math.log1p(count(text, /\b(?:for|while|if|elif|else|return|def)\b.*:?$/gm)), // lines of code logic
    Number(/```/.test(text)), // code
    count(text, /^[A-E]\. /gm), // choices
    words.filter((word) => word.length > 9).length / words.length, // long words
    count(text, /\?/g), // questions
  ];
}

/** Solves A x = b. */
function solve(a: number[][], b: number[]): number[] {
  const m = a.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < m.length; i++) {
    let best = i;
    for (let r = i + 1; r < m.length; r++) if (Math.abs(m[r][i]) > Math.abs(m[best][i])) best = r;
    [m[i], m[best]] = [m[best], m[i]];
    for (let r = i + 1; r < m.length; r++) {
      const factor = m[r][i] / m[i][i];
      if (factor) for (let c = i; c <= m.length; c++) m[r][c] -= factor * m[i][c];
    }
  }
  const x = new Array<number>(m.length).fill(0);
  for (let i = m.length - 1; i >= 0; i--) {
    x[i] = (m[i][m.length] - m[i].reduce((sum, v, c) => (c > i && c < m.length ? sum + v * x[c] : sum), 0)) / m[i][i];
  }
  return x;
}

type Learn = (known: Case[]) => (c: Case) => number;

/** Learns a weight for every clue (ridge regression). */
const fromClues: Learn = (known) => {
  const rows = known.map(clues);
  const centre = rows[0].map((_, j) => mean(rows.map((row) => row[j])));
  const spread = rows[0].map((_, j) => Math.sqrt(mean(rows.map((row) => (row[j] - centre[j]) ** 2))) || 1);
  const scale = (row: number[]) => row.map((v, j) => (v - centre[j]) / spread[j]);
  const x = rows.map(scale);
  const base = mean(known.map((c) => c.gain));
  const a = centre.map((_, i) => centre.map((_, j) => x.reduce((sum, row) => sum + row[i] * row[j], 0) + (i === j ? 50 : 0)));
  const b = centre.map((_, i) => x.reduce((sum, row, n) => sum + row[i] * (known[n].gain - base), 0));
  const weights = solve(a, b);
  return (c) => base + dot(weights, scale(clues(c)));
};

/** The learning router that was measured before. */
const fromSimilar: Learn = (known) => (c) =>
  mean(
    known
      .map((k) => ({ gain: k.gain, near: dot(c.vector, k.vector) }))
      .sort((a, b) => b.near - a.near)
      .slice(0, 40)
      .map((k) => k.gain),
  );

const fromBoth: Learn = (known) => {
  const [a, b] = [fromClues(known), fromSimilar(known)];
  return (c) => a(c) + b(c);
};

const fromRules: Learn = () => (c) =>
  scoreRequest({ model: 'auto', max_tokens: 400, messages: [{ role: 'user', content: c.text }] }).score;

/** How often each prompt goes to the large model, over all the random splits. */
function choose(learn: Learn): number[][] {
  const next = seeded(7);
  const used = SHARES.map(() => cases.map(() => 0));
  for (let repeat = 0; repeat < REPEATS; repeat++) {
    const order = cases.map((_, i) => ({ i, key: next() })).sort((a, b) => a.key - b.key).map(({ i }) => i);
    const scores = new Array<number>(cases.length);
    for (let fold = 0; fold < FOLDS; fold++) {
      const score = learn(order.filter((_, at) => at % FOLDS !== fold).map((i) => cases[i]));
      for (const i of order.filter((_, at) => at % FOLDS === fold)) scores[i] = score(cases[i]);
    }
    // "order" is random, so equal scores are split at random.
    const ranked = [...order].sort((a, b) => scores[b] - scores[a]);
    SHARES.forEach((share, s) => ranked.slice(0, Math.round(share * cases.length)).forEach((i) => (used[s][i] += 1 / REPEATS)));
  }
  return used;
}

/** Extra right answers over a random choice of the same size, with its 95% range. */
function overRandom(used: number[]) {
  const gainOf = (picks: number[]) =>
    mean(picks.map((i) => used[i] * cases[i].gain)) - mean(picks.map((i) => used[i])) * mean(picks.map((i) => cases[i].gain));
  const next = seeded(1);
  const gains = Array.from({ length: 5000 }, () => gainOf(cases.map(() => Math.floor(next() * cases.length)))).sort((a, b) => a - b);
  return { points: points(gainOf(cases.map((_, i) => i))), range95: [points(gains[125]), points(gains[4874])] };
}

const smallRight = mean(cases.map((c) => Number(small.get(c.id)!.correct)));
const needLarge = cases.filter((c) => c.gain > 0).length;
console.log(`${cases.length} prompts, ${needLarge} need the large model. Always small ${points(smallRight)}%, always large ${points(smallRight + mean(cases.map((c) => c.gain)))}%`);
for (const [name, learn] of Object.entries({ fromRules, fromSimilar, fromClues, fromBoth })) {
  const used = choose(learn);
  // The bar: the average over all shares, so no single lucky share can be picked afterwards.
  const overall = overRandom(cases.map((_, i) => mean(used.map((u) => u[i]))));
  console.log(`\n${name}: ${overall.points} points over random, 95% range ${overall.range95.join(' to ')}`);
  SHARES.forEach((share, s) => {
    const right = smallRight + mean(cases.map((c, i) => used[s][i] * c.gain));
    const { points: gain, range95 } = overRandom(used[s]);
    console.log(`  ${100 * share}% large: ${points(right)}% right, ${gain} over random (${range95.join(' to ')})`);
  });
}
