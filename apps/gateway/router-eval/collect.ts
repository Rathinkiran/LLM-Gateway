/**
 * Collects what the learning router learns from: which model answers which prompt correctly.
 *
 *   collect.ts prompts        downloads public questions with known answers
 *   collect.ts run <model>    asks a local model all of them. Stop and restart at any time
 *   collect.ts regrade        marks the saved answers again, after a change in grade.ts
 *   collect.ts embed          turns every prompt into numbers that stand for its meaning
 *
 * The question texts belong to their datasets, so data/ is not committed.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isCorrect, type Answer, type Kind, type Prompt } from './grade.ts';

const DATA = new URL('./data/', import.meta.url);
const OLLAMA = 'http://127.0.0.1:11434';
const EMBEDDING_MODEL = 'nomic-embed-text';
const MAX_TOKENS = 400;
const LEARN_SHARE = 2 / 3;
/** ROUTER_SET=final works on a second set of questions, all hidden, that shares none with the first. */
const FINAL = process.env.ROUTER_SET === 'final';
const SET = FINAL ? 'final-' : '';
/** Rows per download. */
const BLOCK = 30;

/** A fixed random order, so every run picks the same questions. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
const next = random(process.env.ROUTER_SET === 'final' ? 20270103 : 20270102);
function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

interface Source {
  name: string;
  dataset: string;
  config: string;
  split: string;
  count: number;
  kind: Kind;
  /** Returns nothing for a question that cannot be used. */
  read(row: any): { text: string; expected: string[] } | undefined;
}

const LETTERS = ['A', 'B', 'C', 'D', 'E'];
const NEWS = ['World', 'Sports', 'Business', 'Science and technology'];
const choices = (question: string, options: string[]) =>
  `${question}\n\n${options.map((o, i) => `${LETTERS[i]}. ${o}`).join('\n')}\n\nReply with only the letter of the right answer.`;

const SOURCES: Source[] = [
  {
    name: 'maths', dataset: 'openai/gsm8k', config: 'main', split: 'test', count: 120, kind: 'number',
    read: (r) => ({
      text: `${r.question}\n\nWork it out in a few short lines. End with "Answer: " and the number.`,
      expected: [r.answer.split('####')[1].trim().replaceAll(',', '')],
    }),
  },
  {
    name: 'code', dataset: 'cruxeval-org/cruxeval', config: 'default', split: 'test', count: 100, kind: 'value',
    read: (r) => ({
      text: `What does this return?\n\n\`\`\`python\n${r.code}\n\`\`\`\n\nf(${r.input})\n\nWork it out in a few short lines. End with "Answer: " and the exact Python value.`,
      expected: [r.output],
    }),
  },
  {
    name: 'science', dataset: 'allenai/ai2_arc', config: 'ARC-Challenge', split: 'test', count: 90, kind: 'letter',
    read: (r) => {
      const at = r.choices.label.indexOf(r.answerKey);
      if (at < 0 || r.choices.text.length > LETTERS.length) return undefined;
      return { text: choices(r.question, r.choices.text), expected: [LETTERS[at]] };
    },
  },
  {
    name: 'knowledge', dataset: 'cais/mmlu', config: 'all', split: 'test', count: 130, kind: 'letter',
    read: (r) => ({ text: choices(r.question, r.choices), expected: [LETTERS[r.answer]] }),
  },
  {
    name: 'news', dataset: 'fancyzhx/ag_news', config: 'default', split: 'test', count: 80, kind: 'label',
    read: (r) => ({
      text: `Classify this news story as one of: ${NEWS.join(', ')}. Reply with only the label.\n\n${r.text}`,
      expected: [NEWS[r.label]],
    }),
  },
  {
    name: 'extraction', dataset: 'rajpurkar/squad', config: 'plain_text', split: 'validation', count: 80, kind: 'text',
    read: (r) => ({
      text: `Extract the answer from the text. Reply with only the shortest exact phrase.\n\nText: ${r.context}\n\nQuestion: ${r.question}`,
      expected: [...new Set<string>(r.answers.text)],
    }),
  },
];

const file = (name: string) => new URL(name, DATA);
const readLines = <T>(name: string): T[] =>
  existsSync(file(name)) ? readFileSync(file(name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

/** Every page is kept, so a second run does not download it again. Slow on purpose: the site limits requests. */
async function getJson(url: string): Promise<any> {
  const page = new URL(`pages/${createHash('sha256').update(url).digest('hex')}.json`, DATA);
  if (existsSync(page)) return JSON.parse(readFileSync(page, 'utf8'));
  for (let attempt = 1; attempt <= 8; attempt++) {
    await sleep(1500);
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
    if (res?.ok) {
      const text = await res.text();
      writeFileSync(page, text);
      return JSON.parse(text);
    }
    await sleep(Math.max(Number(res?.headers.get('retry-after')) || 0, attempt * 10) * 1000);
  }
  throw new Error(`Could not download ${url}`);
}

async function downloadPrompts() {
  const all: Prompt[] = [];
  const seen = new Set(FINAL ? readLines<Prompt>('prompts.jsonl').map((p) => p.text) : []);
  if (FINAL && seen.size === 0) throw new Error('Download the first set before the final one');
  for (const source of SOURCES) {
    const query = new URLSearchParams({ dataset: source.dataset, config: source.config, split: source.split });
    const rows = (offset: number, length: number) =>
      getJson(`https://datasets-server.huggingface.co/rows?${query}&offset=${offset}&length=${length}`);
    const total = (await rows(0, 1)).num_rows_total as number;
    // Blocks from all over the dataset, because neighbours are often about the same subject.
    const blocks = shuffle(Array.from({ length: Math.floor(total / BLOCK) }, (_, i) => i * BLOCK)).slice(0, 12);
    const pool: { text: string; expected: string[] }[] = [];
    for (const offset of blocks) {
      for (const { row } of (await rows(offset, BLOCK)).rows) {
        const prompt = source.read(row);
        if (prompt && prompt.text.length < 4000 && !seen.has(prompt.text)) pool.push(prompt);
      }
    }
    const unique = [...new Map(pool.map((p) => [p.text, p])).values()];
    const picked = shuffle(unique).slice(0, source.count);
    if (picked.length < source.count) throw new Error(`Only ${picked.length} usable questions in ${source.name}`);
    // The same share of every kind is hidden.
    const learn = Math.round(source.count * LEARN_SHARE);
    picked.forEach((p, i) =>
      all.push({ id: `${SET}${source.name}-${i}`, source: source.name, kind: source.kind, hidden: FINAL || i >= learn, ...p }),
    );
    console.log(`${source.name}: ${picked.length} of ${total}`);
  }
  writeFileSync(file(`${SET}prompts.jsonl`), shuffle(all).map((p) => JSON.stringify(p)).join('\n') + '\n');
  console.log(`${all.length} prompts, ${all.filter((p) => p.hidden).length} hidden`);
}

async function ollama(path: string, body: object): Promise<any> {
  const res = await fetch(`${OLLAMA}${path}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
  const json = (await res.json()) as any;
  if (!res.ok || json.error) throw new Error(json.error ?? `Ollama returned ${res.status}`);
  return json;
}

const answersFile = (model: string) => `${SET}answers-${model.replaceAll(/[^\w.]/g, '-')}.jsonl`;

function regrade(model: string) {
  const prompts = new Map(readLines<Prompt>(`${SET}prompts.jsonl`).map((p) => [p.id, p]));
  const answers = readLines<Answer>(answersFile(model));
  const marked = answers.map((a) => ({ ...a, correct: isCorrect(prompts.get(a.id)!, a.text) }));
  writeFileSync(file(answersFile(model)), marked.map((a) => JSON.stringify(a)).join('\n') + '\n');
  console.log(`${model}: ${marked.filter((a, i) => a.correct !== answers[i].correct).length} of ${marked.length} marks changed`);
}

async function runModel(model: string) {
  const name = answersFile(model);
  const done = new Set(readLines<Answer>(name).map((a) => a.id));
  const prompts = readLines<Prompt>(`${SET}prompts.jsonl`).filter((p) => !done.has(p.id));
  console.log(`${model}: ${done.size} done, ${prompts.length} to go`);
  let right = 0;
  for (const [i, prompt] of prompts.entries()) {
    const start = performance.now();
    const res = await ollama('/api/chat', {
      model,
      stream: false,
      think: false,
      messages: [{ role: 'user', content: prompt.text }],
      options: { temperature: 0, num_predict: MAX_TOKENS, seed: 1 },
    }).catch((error: Error) => {
      // The model got stuck repeating itself. That is a wrong answer, not a broken test.
      if (!error.message.includes('token repeat limit')) throw error;
      return { message: { content: '' }, done_reason: 'repeating' };
    });
    const answer: Answer = {
      id: prompt.id,
      text: res.message.content,
      correct: isCorrect(prompt, res.message.content),
      cutOff: res.done_reason === 'length',
      stuck: res.done_reason === 'repeating',
      inputTokens: res.prompt_eval_count ?? 0,
      outputTokens: res.eval_count ?? 0,
      ms: Math.round(performance.now() - start),
    };
    appendFileSync(file(name), JSON.stringify(answer) + '\n');
    if (answer.correct) right++;
    if ((i + 1) % 25 === 0) console.log(`${new Date().toTimeString().slice(0, 8)} ${i + 1}/${prompts.length}, ${right} right`);
  }
}

async function embed() {
  const prompts = readLines<Prompt>('prompts.jsonl');
  const lines: string[] = [];
  for (let i = 0; i < prompts.length; i += 20) {
    const batch = prompts.slice(i, i + 20);
    const { embeddings } = await ollama('/api/embed', {
      model: EMBEDDING_MODEL,
      input: batch.map((p) => `clustering: ${p.text}`),
    });
    batch.forEach((p, j) => lines.push(JSON.stringify({ id: p.id, embedding: embeddings[j] })));
  }
  writeFileSync(file('embeddings.jsonl'), lines.join('\n') + '\n');
  console.log(`${lines.length} prompts embedded`);
}

mkdirSync(new URL('pages/', DATA), { recursive: true });
const [command, model] = process.argv.slice(2);
if (command === 'prompts') await downloadPrompts();
else if (command === 'run' && model) await runModel(model);
else if (command === 'regrade' && model) regrade(model);
else if (command === 'embed') await embed();
else console.error('Usage: collect.ts prompts | run <model> | regrade <model> | embed');
