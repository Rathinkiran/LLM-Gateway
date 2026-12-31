import { BadRequestException } from '@nestjs/common';
import type { ChatRequest } from '../providers/provider.js';

/**
 * Checks only what the gateway relies on. Other OpenAI fields are left for the model to judge.
 * Always sets max_tokens, because the budget check needs to know the most a reply can cost.
 */
export function parseChatRequest(body: unknown, defaultMaxTokens: number): ChatRequest {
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
  if (body.stream) throw new BadRequestException('Streaming is not supported yet. Remove "stream" or set it to false.');
  if (body.n !== undefined && body.n !== null && body.n !== 1) throw new BadRequestException('Only "n": 1 is supported');

  const { max_completion_tokens: newName, max_tokens: oldName, ...rest } = body;
  const maxTokens = newName ?? oldName ?? defaultMaxTokens;
  if (!Number.isSafeInteger(maxTokens) || (maxTokens as number) <= 0) {
    throw new BadRequestException('"max_tokens" must be a positive whole number');
  }
  return { ...rest, max_tokens: maxTokens } as ChatRequest;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
