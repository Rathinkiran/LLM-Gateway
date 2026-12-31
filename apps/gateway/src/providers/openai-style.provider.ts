import { request } from 'undici';
import type { ModelEntity } from '../db/entities.js';
import {
  ProviderError,
  type ChatRequest,
  type ChatResponse,
  type ModelProvider,
  type ProviderErrorType,
} from './provider.js';

/** Calls any server with an OpenAI-style API. Ollama and the fake provider both have one. */
export class OpenAiStyleProvider implements ModelProvider {
  readonly name: string;

  constructor(private readonly model: Pick<ModelEntity, 'name' | 'upstreamName' | 'baseUrl'>) {
    this.name = model.name;
  }

  async chat(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse> {
    let status: number;
    let retryAfter: string | undefined;
    let text: string;
    try {
      const res = await request(`${this.model.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...req, model: this.model.upstreamName }),
        signal,
      });
      status = res.statusCode;
      const header = res.headers['retry-after'];
      retryAfter = Array.isArray(header) ? header[0] : header;
      text = await res.body.text();
    } catch (error) {
      if (signal.aborted) throw new ProviderError('timeout', `${this.name} did not answer in time`);
      throw new ProviderError('connection', `Could not reach ${this.name}: ${(error as Error).message}`);
    }

    const body = parseObject(text);
    if (status !== 200) {
      const detail = (body?.error as { message?: unknown } | undefined)?.message;
      const reason = typeof detail === 'string' ? `: ${detail}` : '';
      throw new ProviderError(errorTypeFor(status), `${this.name} returned ${status}${reason}`, retryAfter);
    }
    if (!body || !Array.isArray(body.choices) || body.choices.length === 0) {
      throw new ProviderError('invalid_response', `${this.name} returned a reply without choices`);
    }
    return this.normalise(body, body.choices);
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
