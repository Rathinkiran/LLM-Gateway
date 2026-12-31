import { request, type Dispatcher } from 'undici';
import type { ModelEntity } from '../db/entities.js';
import {
  ProviderError,
  type ChatChunk,
  type ChatRequest,
  type ChatResponse,
  type ModelProvider,
  type ProviderErrorType,
} from './provider.js';

/** Calls any server with an OpenAI-style API. Ollama and the fake provider both have one. */
export class OpenAiStyleProvider implements ModelProvider {
  readonly name: string;

  constructor(
    private readonly model: Pick<ModelEntity, 'name' | 'upstreamName'>,
    private readonly url: string,
  ) {
    this.name = model.name;
  }

  async chat(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    const res = await this.send(req, signal);
    const body = parseObject(await this.guard(signal, () => res.body.text()));
    if (!body || !Array.isArray(body.choices) || body.choices.length === 0) {
      throw new ProviderError('invalid_response', `${this.name} returned a reply without choices`);
    }
    return this.normalise(body, body.choices);
  }

  async *stream(req: ChatRequest, signal: AbortSignal): AsyncGenerator<ChatChunk> {
    // Without include_usage the reply has no token counts, and the full reservation would be charged.
    const res = await this.send({ ...req, stream: true, stream_options: { include_usage: true } }, signal);
    const events = readEvents(res.body)[Symbol.asyncIterator]();
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await this.guard(signal, () => events.next());
        if (done || value === '[DONE]') break;
        const chunk = parseObject(value);
        if (!chunk || !Array.isArray(chunk.choices)) {
          const detail = (chunk?.error as { message?: unknown } | undefined)?.message;
          throw chunk?.error
            ? new ProviderError('server_error', `${this.name} stopped with an error: ${String(detail)}`)
            : new ProviderError('invalid_response', `${this.name} sent a broken piece of a stream`);
        }
        const choices = chunk.choices as ChatChunk['choices'];
        finished ||= choices.some((choice) => choice.finish_reason);
        yield { ...chunk, model: this.name, choices, usage: readUsage(chunk.usage) };
      }
    } finally {
      res.body.destroy();
    }
    if (!finished) throw new ProviderError('connection', `${this.name} stopped before its reply was complete`);
  }

  /** Sends the request and turns any status other than 200 into a ProviderError. */
  private async send(req: ChatRequest, signal: AbortSignal): Promise<Dispatcher.ResponseData> {
    const res = await this.guard(signal, () =>
      request(`${this.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...req, model: this.model.upstreamName }),
        signal,
      }),
    );
    if (res.statusCode === 200) return res;

    const body = parseObject(await this.guard(signal, () => res.body.text()));
    const detail = (body?.error as { message?: unknown } | undefined)?.message;
    const reason = typeof detail === 'string' ? `: ${detail}` : '';
    const header = res.headers['retry-after'];
    throw new ProviderError(
      errorTypeFor(res.statusCode),
      `${this.name} returned ${res.statusCode}${reason}`,
      Array.isArray(header) ? header[0] : header,
    );
  }

  private async guard<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      signal.throwIfAborted();
      throw new ProviderError('connection', `Lost the connection to ${this.name}: ${(error as Error).message}`);
    }
  }

  private normalise(body: Record<string, unknown>, choices: unknown[]): ChatResponse {
    return {
      ...body,
      id: String(body.id ?? ''),
      object: 'chat.completion',
      created: Number(body.created ?? Math.floor(Date.now() / 1000)),
      model: this.name,
      choices,
      usage: readUsage(body.usage),
    };
  }
}

/** Yields the data of each server-sent event. Network pieces can end anywhere, even inside a character. */
async function* readEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const bytes of body) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split('\n');
    rest = lines.pop()!;
    for (const line of lines) if (line.startsWith('data:')) yield line.slice(5).trim();
  }
  if (rest.startsWith('data:')) yield rest.slice(5).trim();
}

/** Returns undefined unless both counts are real, so a missing count is never mistaken for a free call. */
function readUsage(value: unknown): ChatResponse['usage'] {
  const usage = value as ChatResponse['usage'] | null;
  if (!usage || !isCount(usage.prompt_tokens) || !isCount(usage.completion_tokens)) return undefined;
  return { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens };
}

const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function errorTypeFor(status: number): ProviderErrorType {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'model_not_found';
  if (status >= 400 && status < 500) return 'bad_request';
  return 'server_error';
}
