import { BadRequestException } from '@nestjs/common';
import type { ChatRequest } from '../providers/provider.js';
import { buildAnswerCheck, type AnswerCheck } from '../validation/json-check.js';

export interface ParsedRequest {
  /** Without the streaming fields, which the gateway sets itself. */
  req: ChatRequest;
  stream: boolean;
  /** The app asked for token counts at the end of its stream. */
  includeUsage: boolean;
  /** Set if the app asked for JSON. */
  check?: AnswerCheck;
}

/**
 * Checks only what the gateway relies on. Other OpenAI fields are left for the model to judge.
 * Always sets max_tokens, because the budget check needs to know the most a reply can cost.
 */
export function parseChatRequest(body: unknown, defaultMaxTokens: number): ParsedRequest {
  if (!isObject(body)) throw new BadRequestException('Request body must be a JSON object');
  if (typeof body.model !== 'string' || !body.model) {
    throw new BadRequestException('"model" is required. Use "auto" or a model name.');
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new BadRequestException('"messages" must be a non-empty array');
  }
  if (!body.messages.every((m) => isObject(m) && typeof m.role === 'string')) {
    throw new BadRequestException('Every message needs a "role"');
  }
  if (body.stream !== undefined && body.stream !== null && typeof body.stream !== 'boolean') {
    throw new BadRequestException('"stream" must be true or false');
  }
  if (body.n !== undefined && body.n !== null && body.n !== 1) throw new BadRequestException('Only "n": 1 is supported');

  const { max_completion_tokens: newName, max_tokens: oldName, stream, stream_options: options, ...rest } = body;
  const maxTokens = newName ?? oldName ?? defaultMaxTokens;
  if (!Number.isSafeInteger(maxTokens) || (maxTokens as number) <= 0) {
    throw new BadRequestException('"max_tokens" must be a positive whole number');
  }
  return {
    req: { ...rest, max_tokens: maxTokens } as ChatRequest,
    stream: stream === true,
    includeUsage: isObject(options) && options.include_usage === true,
    check: buildAnswerCheck(rest.response_format),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
