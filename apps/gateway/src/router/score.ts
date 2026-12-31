import type { ChatRequest } from '../providers/provider.js';

const LONG_PROMPT_TOKENS = 1500;
/** Prompts longer than this are not "short", even if they ask for a simple task. */
const SHORT_PROMPT_TOKENS = 300;
/** Characters read from the start and from the end of a long prompt. */
const SAMPLE = 2000;
export const HARD_SCORE = 2;

const CODE = [
  /```/,
  /\b(?:function|class|interface|const|let|var|def|public|private|import)\s+[\w{*]+.*[({;:=]/,
  /\bSELECT\b[\s\S]+\bFROM\b/,
  /^\s*at .+[(:]\S*:\d+/m,
  /Traceback \(most recent call last\)|\b\w+(?:Error|Exception):/,
];
const REASONING = /\b(?:compare|comparison|plan|prove|proof|debug)\b/i;
const SIMPLE_TASK = /\b(?:classify|categori[sz]e|extract|label|tag)\b/i;

/** About 4 bytes per token. */
export const estimateTokens = (messages: unknown) => Buffer.byteLength(JSON.stringify(messages)) / 4;

/** Rates how hard a request is, with the reasons, such as "score=4: code, long prompt". */
export function scoreRequest(req: ChatRequest): { score: number; reason: string } {
  // Only what the user wrote. A system prompt repeats in every request and would skew every score.
  const text = req.messages
    .filter((message) => message.role === 'user')
    .map((message) => textOf(message.content))
    .join('\n');
  // Enough to judge by. Some patterns get very slow on long repetitive text.
  const sample = text.length > 2 * SAMPLE ? `${text.slice(0, SAMPLE)}\n${text.slice(-SAMPLE)}` : text;
  const tokens = estimateTokens(req.messages);

  const signals: [string, number][] = [];
  if (tokens > LONG_PROMPT_TOKENS) signals.push(['long prompt', 2]);
  if (CODE.some((pattern) => pattern.test(sample))) signals.push(['code', 2]);
  if (REASONING.test(sample)) signals.push(['reasoning', 2]);
  if (wantsNestedJson(req.response_format)) signals.push(['nested JSON', 1]);
  if (tokens < SHORT_PROMPT_TOKENS && SIMPLE_TASK.test(sample)) signals.push(['simple task', -2]);

  const score = signals.reduce((sum, [, points]) => sum + points, 0);
  const names = signals.map(([name]) => name).join(', ');
  return { score, reason: names ? `score=${score}: ${names}` : `score=${score}` };
}

/** Content is a string, or a list of parts such as { type: "text", text: "..." }. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
}

/** True if a field inside the top-level object is itself an object, or a list of objects. */
function wantsNestedJson(format: unknown): boolean {
  const schema = (format as { json_schema?: { schema?: { properties?: unknown } } } | undefined)?.json_schema?.schema;
  if (typeof schema?.properties !== 'object' || schema.properties === null) return false;
  return Object.values(schema.properties).some(
    (field) => field?.type === 'object' || field?.properties || field?.items?.type === 'object' || field?.items?.properties,
  );
}
