import type { ChatChunk, ChatResponse } from './provider.js';

type Fields = Record<string, unknown>;

/** Builds the full reply from the pieces of a finished stream. */
export function joinChunks(chunks: ChatChunk[]): ChatResponse {
  const message: Fields = { role: 'assistant', content: null };
  const tools: Fields[] = [];
  let finishReason: string | null = null;
  let usage: ChatResponse['usage'];
  for (const chunk of chunks) {
    usage = chunk.usage ?? usage;
    const choice = chunk.choices[0];
    finishReason = choice?.finish_reason ?? finishReason;
    for (const [name, value] of Object.entries(choice?.delta ?? {})) {
      if (name === 'tool_calls') for (const part of value as Fields[]) addTool(tools, part);
      else if (name !== 'role') addField(message, name, value);
    }
  }
  if (tools.length > 0) message.tool_calls = tools.filter(Boolean);
  const { id, created, model } = chunks[0];
  return {
    id: String(id ?? ''),
    object: 'chat.completion',
    created: Number(created ?? Math.floor(Date.now() / 1000)),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  };
}

/** Sends a full reply as a stream: one piece with the whole answer, one that ends it, and one with the usage. */
export function splitIntoChunks({ id, created, model, choices, usage }: ChatResponse): ChatChunk[] {
  const { message, finish_reason } = choices[0] as { message: Fields; finish_reason: string | null };
  const { tool_calls: tools, ...delta } = message;
  if (Array.isArray(tools)) delta.tool_calls = tools.map((tool, index) => ({ index, ...tool }));
  const base = { id, object: 'chat.completion.chunk', created, model };
  return [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish_reason ?? 'stop' }] },
    { ...base, choices: [], usage },
  ];
}

/** Text arrives in pieces that belong together. Any other value replaces the one before it. */
function addField(target: Fields, name: string, value: unknown): void {
  if (value === null || value === undefined) return;
  target[name] = typeof value === 'string' && typeof target[name] === 'string' ? target[name] + value : value;
}

/** The arguments of a tool call arrive in pieces. Its ID, type and name arrive once. */
function addTool(tools: Fields[], { index, function: fn, ...rest }: Fields): void {
  const tool = (tools[Number(index ?? 0)] ??= {});
  Object.assign(tool, rest);
  if (!fn) return;
  const { arguments: args, ...names } = fn as Fields;
  const whole = (tool.function ??= { arguments: '' }) as Fields;
  Object.assign(whole, names);
  addField(whole, 'arguments', args);
}
