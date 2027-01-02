/**
 * Compares ways to choose a model, using the collected answers.
 *
 *   evaluate.ts learn     chooses the settings, using only the prompts for learning
 *   evaluate.ts hidden    scores everything once on the hidden prompts, and saves results/router.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { HARD_SCORE, scoreRequest } from '../src/router/score.ts';
import type { Answer, Prompt } from './grade.ts';

const DATA = new URL('./data/', import.meta.url);
const RESULTS = new URL('../../../results/', import.meta.url);
const SMALL = 'qwen3.5:4b';
const LARGE = 'qwen3.5:9b';
const FOLDS = 5;
/** The router may be this much worse than always using the large model. Fixed before seeing any result. */
const ALLOWED_LOSS = 0.01;
const NEIGHBOURS = [5, 10, 20, 30, 40];
const MIN_GAINS = [-0.05, 0, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4];

interface Case extends Prompt {
  vector: number[];
  small: Answer;
  large: Answer;
}
interface Settings {
  neighbours: number;
  /** Use the large model if it did better than the small one on similar prompts by more than this. */
  minGain: number;
}

const lines = <T>(name: string): T[] =>
  readFileSync(new URL(name, DATA), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const byId = <T extends { id: string }>(items: T[]) => new Map(items.map((item) => [item.id, item]));

function load(): Case[] {
  const fileOf = (model: string) => `answers-${model.replaceAll(/[^\w.]/g, '-')}.jsonl`;
  const small = byId(lines<Answer>(fileOf(SMALL)));
  const large = byId(lines<Answer>(fileOf(LARGE)));
  const vectors = byId(lines<{ id: string; embedding: number[] }>('embeddings.jsonl'));
  return lines<Prompt>('prompts.jsonl').map((prompt) => {
    const [s, l, v] = [small.get(prompt.id), large.get(prompt.id), vectors.get(prompt.id)];
    if (!s || !l || !v) throw new Error(`${prompt.id} is not complete. Run collect.ts first.`);
    return { ...prompt, small: s, large: l, vector: v.embedding };
  });
}

// Ollama returns vectors of length 1, so this is the cosine similarity.
const similarity = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);

/** How much more often the large model was right on the most similar known prompts. */
function expectedGain(vector: number[], known: Case[], neighbours: number): number {
  const nearest = known
    .map((c) => ({ c, near: similarity(vector, c.vector) }))
    .sort((a, b) => b.near - a.near)
    .slice(0, neighbours);
  return nearest.reduce((sum, { c }) => sum + Number(c.large.correct) - Number(c.small.correct), 0) / nearest.length;
}

const learned = (known: Case[], { neighbours, minGain }: Settings) => (c: Case) =>
  expectedGain(c.vector, known, neighbours) > minGain;
const keywordRules = (c: Case) =>
  scoreRequest({ model: 'auto', max_tokens: 400, messages: [{ role: 'user', content: c.text }] }).score >= HARD_SCORE;

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const percent = (value: number) => Number((100 * value).toFixed(1));

/** True means the large model is used. */
function score(cases: Case[], useLarge: boolean[]) {
  const answers = cases.map((c, i) => (useLarge[i] ? c.large : c.small));
  return {
    correctPercent: percent(mean(answers.map((a) => Number(a.correct)))),
    largeModelPercent: percent(mean(useLarge.map(Number))),
    meanSeconds: Number((mean(answers.map((a) => a.ms)) / 1000).toFixed(2)),
  };
}

/** Every learning prompt is judged by a router that has not seen it. */
function crossValidate(cases: Case[], settings: Settings, size = Infinity): boolean[] {
  return cases.map((c, i) => {
    const known = cases.filter((_, j) => j % FOLDS !== i % FOLDS).slice(0, size);
    return learned(known, settings)(c);
  });
}

function chooseSettings(cases: Case[]) {
  const accuracy = (useLarge: boolean[]) => mean(cases.map((c, i) => Number((useLarge[i] ? c.large : c.small).correct)));
  const target = accuracy(cases.map(() => true)) - ALLOWED_LOSS;
  const options = NEIGHBOURS.flatMap((neighbours) =>
    MIN_GAINS.map((minGain) => {
      const choice = crossValidate(cases, { neighbours, minGain });
      return { neighbours, minGain, accuracy: accuracy(choice), large: mean(choice.map(Number)) };
    }),
  );
  // The fewest large calls among those that are good enough. If none is, the most accurate one.
  const good = options.filter((o) => o.accuracy >= target).sort((a, b) => a.large - b.large || b.accuracy - a.accuracy);
  return { chosen: good[0] ?? options.sort((a, b) => b.accuracy - a.accuracy)[0], options };
}

/**
 * The router against choosing at random, with the same share of large calls. Beating this is the real test:
 * any router looks better than the rules if it simply uses the large model more often.
 */
function gainOverRandom(cases: Case[], useLarge: boolean[]) {
  const gain = (picks: number[]) => {
    const share = mean(picks.map((i) => Number(useLarge[i])));
    return mean(
      picks.map((i) => {
        const [small, large] = [Number(cases[i].small.correct), Number(cases[i].large.correct)];
        return (useLarge[i] ? large : small) - (share * large + (1 - share) * small);
      }),
    );
  };
  const next = seeded();
  const gains = Array.from({ length: 10_000 }, () => gain(cases.map(() => Math.floor(next() * cases.length))));
  gains.sort((x, y) => x - y);
  return { points: percent(gain(cases.map((_, i) => i))), range95: [percent(gains[250]), percent(gains[9749])] };
}

function seeded() {
  let seed = 1;
  return () => (seed = (seed * 48271) % 2147483647) / 2147483647;
}

/** The 95% range of the difference in correct answers, from drawing the prompts again 10,000 times. */
function differenceRange(cases: Case[], a: boolean[], b: boolean[]): [number, number] {
  const right = (c: Case, large: boolean) => Number((large ? c.large : c.small).correct);
  const differences = cases.map((c, i) => right(c, a[i]) - right(c, b[i]));
  const next = seeded();
  const means = Array.from({ length: 10_000 }, () => mean(differences.map(() => differences[Math.floor(next() * differences.length)])));
  means.sort((x, y) => x - y);
  return [percent(means[250]), percent(means[9749])];
}

const all = load();
const known = all.filter((c) => !c.hidden);
const hidden = all.filter((c) => c.hidden);
const { chosen } = chooseSettings(known);
const settings: Settings = { neighbours: chosen.neighbours, minGain: chosen.minGain };
const outcomes = (cases: Case[]) => ({
  bothRight: cases.filter((c) => c.small.correct && c.large.correct).length,
  onlyLargeRight: cases.filter((c) => !c.small.correct && c.large.correct).length,
  onlySmallRight: cases.filter((c) => c.small.correct && !c.large.correct).length,
  bothWrong: cases.filter((c) => !c.small.correct && !c.large.correct).length,
});
const strategies = (cases: Case[], router: boolean[]) => ({
  alwaysSmall: cases.map(() => false),
  alwaysLarge: cases.map(() => true),
  keywordRules: cases.map(keywordRules),
  learningRouter: router,
});

if (process.argv[2] === 'learn') {
  console.log('settings', settings, outcomes(known));
  for (const [name, choice] of Object.entries(strategies(known, crossValidate(known, settings)))) console.log(name, score(known, choice));
  for (const source of new Set(known.map((c) => c.source))) {
    const part = known.filter((c) => c.source === source);
    console.log(source, part.length, 'small', score(part, part.map(() => false)).correctPercent, 'large', score(part, part.map(() => true)).correctPercent, outcomes(part));
  }
  console.log('router over random', gainOverRandom(known, crossValidate(known, settings)), 'rules over random', gainOverRandom(known, known.map(keywordRules)));
  for (const size of [50, 100, 200, 320]) console.log(`with ${size} known prompts`, score(known, crossValidate(known, settings, size)));
} else if (process.argv[2] === 'hidden') {
  const ways = strategies(hidden, hidden.map(learned(known, settings)));
  const result = {
    scenario: 'router',
    finishedAt: new Date().toISOString(),
    config: { small: SMALL, large: LARGE, known: known.length, hidden: hidden.length, ...settings },
    outcomes: outcomes(hidden),
    strategies: Object.fromEntries(Object.entries(ways).map(([name, choice]) => [name, score(hidden, choice)])),
    gainOverRandomChoice: {
      keywordRules: gainOverRandom(hidden, ways.keywordRules),
      learningRouter: gainOverRandom(hidden, ways.learningRouter),
    },
    correctDifference95: {
      routerMinusLarge: differenceRange(hidden, ways.learningRouter, ways.alwaysLarge),
      routerMinusRules: differenceRange(hidden, ways.learningRouter, ways.keywordRules),
    },
  };
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(new URL('router.json', RESULTS), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
} else {
  console.error('Usage: evaluate.ts learn | hidden');
}
