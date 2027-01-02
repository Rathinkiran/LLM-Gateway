/**
 * Measures how often "x-gateway-cache: similar" would give the answer to a different question.
 * Uses question pairs from Quora that people labelled as the same or not (sentence-transformers/quora-duplicates).
 * Needs Ollama with qwen3.5:4b and nomic-embed-text, and the internet: node router-eval/similar-questions.ts [tune|hidden]
 * The rules were chosen on "tune". "hidden" was run once, and is used up. To change a rule, test it on other rows.
 */
import { writeFile } from 'node:fs/promises';

const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const half = process.argv[2] === 'hidden' ? 1 : 0;
const ROWS = 'https://datasets-server.huggingface.co/rows?dataset=sentence-transformers%2Fquora-duplicates&config=pair-class&split=train&length=100';

const post = async (path: string, body: object) =>
  (await (await fetch(OLLAMA + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as any;

// The same prefix, cut-off and prompt as in src/cache/similar.service.ts.
const embed = async (text: string): Promise<number[]> =>
  (await post('/v1/embeddings', { model: 'nomic-embed-text', input: `clustering: ${text}` })).data[0].embedding;
const prompt = (a: string, b: string) =>
  `Question A: ${a}\nQuestion B: ${b}\n\nWould one single answer be a correct and complete answer to both questions? ` +
  'Names, numbers, places, direction and time must all match. Answer only Yes or No.';

const pairs: { row: number; a: string; b: string; same: boolean; alike: number; yes?: boolean }[] = [];
for (let block = half; block < 20; block += 2) {
  const { rows } = (await (await fetch(`${ROWS}&offset=${5000 + block * 19_000}`)).json()) as any;
  for (const { row_idx, row } of rows) {
    const [a, b] = [await embed(row.sentence1), await embed(row.sentence2)];
    const alike = a.reduce((sum, x, i) => sum + x * b[i], 0);
    pairs.push({ row: row_idx, a: row.sentence1, b: row.sentence2, same: row.label === 1, alike });
  }
}
// After all embeddings, so the two models do not push each other out of memory.
const ms: number[] = [];
for (const pair of pairs.filter(({ alike }) => alike >= 0.9)) {
  const start = performance.now();
  const reply = await post('/v1/chat/completions', {
    model: 'qwen3.5:4b', messages: [{ role: 'user', content: prompt(pair.a, pair.b) }], max_tokens: 1, temperature: 0, reasoning_effort: 'none',
  });
  ms.push(performance.now() - start);
  pair.yes = reply.choices[0].message.content.trim().toLowerCase() === 'yes';
}

const count = (list: typeof pairs) => ({ matches: list.length, labelledDifferent: list.filter(({ same }) => !same).length });
ms.sort((x, y) => x - y);
const result = {
  scenario: 'similar-questions',
  half: half ? 'hidden' : 'tune',
  finishedAt: new Date().toISOString(),
  pairs: pairs.length,
  labelledSame: pairs.filter(({ same }) => same).length,
  embeddingOnly: count(pairs.filter(({ alike }) => alike >= 0.9)),
  embeddingOnly096: count(pairs.filter(({ alike }) => alike >= 0.96)),
  withModelCheck: count(pairs.filter(({ yes }) => yes)),
  checkMs: { p50: Math.round(ms[Math.floor(ms.length * 0.5)]), p95: Math.round(ms[Math.floor(ms.length * 0.95)]) },
  /** Row numbers in the dataset, so each one can be looked up. */
  wrongRows: pairs.filter(({ yes, same }) => yes && !same).map(({ row }) => row),
};
console.log(result);
await writeFile(new URL(`../../../results/similar-questions-${result.half}.json`, import.meta.url), `${JSON.stringify(result, null, 2)}\n`);
