import { BadRequestException } from '@nestjs/common';
import { Ajv, type Options } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ChatRequest, ChatResponse } from '../providers/provider.js';

const MAX_SCHEMA_BYTES = 64 * 1024;

/** Says what is wrong with an answer, or returns undefined if it is fine. */
export type AnswerCheck = (response: ChatResponse) => string | undefined;

/** Builds the check for "response_format", or undefined if the app did not ask for JSON. Throws 400 for a bad schema. */
export function buildAnswerCheck(format: unknown): AnswerCheck | undefined {
  const { type, json_schema: wrapper } = (format ?? {}) as { type?: unknown; json_schema?: { schema?: unknown } };
  if (type === 'json_schema') {
    const validate = compile(wrapper?.schema);
    return (response) => checkContent(response, validate);
  }
  if (type === 'json_object') {
    return (response) => checkContent(response, (value) => (isObject(value) ? undefined : 'it must be a JSON object'));
  }
  return undefined;
}

function compile(schema: unknown): (value: unknown) => string | undefined {
  if (!isObject(schema)) throw new BadRequestException('"response_format.json_schema.schema" must be an object');
  if (Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA_BYTES) throw new BadRequestException('The JSON Schema is too large');
  const options: Options = { strict: false, logger: false };
  // A new instance each time, because two apps may use the same $id for different schemas.
  const ajv = String(schema.$schema ?? '').includes('draft-07') ? new Ajv(options) : new Ajv2020(options);
  try {
    const validate = ajv.compile(schema);
    // An async schema returns a promise, which would count as valid and crash the gateway when it rejects.
    if ('$async' in validate) throw new Error('"$async" is not supported');
    return (value) => (validate(value) ? undefined : ajv.errorsText(validate.errors, { dataVar: 'answer' }));
  } catch (error) {
    throw new BadRequestException(`The JSON Schema is not valid: ${(error as Error).message}`);
  }
}

function checkContent(response: ChatResponse, validate: (value: unknown) => string | undefined): string | undefined {
  const { message } = response.choices[0] as { message?: { content?: unknown; tool_calls?: unknown[] } };
  if (message?.tool_calls?.length) return undefined;
  if (typeof message?.content !== 'string') return 'it has no text';
  let value: unknown;
  try {
    value = JSON.parse(message.content);
  } catch (error) {
    return `it is not JSON (${(error as Error).message})`;
  }
  return validate(value);
}

/** Shows the model its own answer and what is wrong with it. */
export function repairRequest(req: ChatRequest, response: ChatResponse, problem: string): ChatRequest {
  const { message } = response.choices[0] as { message?: { content?: unknown } };
  return {
    ...req,
    messages: [
      ...req.messages,
      { role: 'assistant', content: message?.content ?? '' },
      { role: 'user', content: `That answer is not valid: ${problem}. Reply again with only the corrected JSON.` },
    ],
  };
}

/** A reply that hit its length limit would be cut off again, so repairing it is pointless. */
export const wasCutOff = (response: ChatResponse) =>
  (response.choices[0] as { finish_reason?: unknown }).finish_reason === 'length';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
