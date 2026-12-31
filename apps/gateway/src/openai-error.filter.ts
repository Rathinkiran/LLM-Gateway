import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { GatewayError } from './gateway-error.js';
import { ProviderError, type ProviderErrorType } from './providers/provider.js';

const PROVIDER_STATUS: Record<ProviderErrorType, number> = {
  rate_limited: 429,
  bad_request: 400,
  timeout: 504,
  server_error: 502,
  connection: 502,
  auth: 502,
  model_not_found: 502,
  invalid_response: 502,
  invalid_format: 502,
};

const logger = new Logger('Errors');

/** Turns any error into the OpenAI shape, so existing OpenAI clients can read it. */
export function toOpenAiError(error: unknown) {
  let status = 500;
  let message = 'Internal gateway error';
  let code: string | null = null;
  let retryAfter: string | number | undefined;

  if (error instanceof ProviderError) {
    status = PROVIDER_STATUS[error.type];
    message = error.message;
    code = `model_${error.type}`.replace('model_model_', 'model_');
    retryAfter = error.retryAfter;
  } else if (error instanceof HttpException) {
    status = error.getStatus();
    message = error.message;
    if (error instanceof GatewayError) {
      code = error.code;
      retryAfter = error.retryAfterSeconds;
    }
  } else if (isClientError(error)) {
    // Raised by Fastify itself, for example when the body is not valid JSON.
    status = error.statusCode;
    message = error.message;
  } else {
    logger.error(error instanceof Error ? error.stack : error);
  }

  const type = status === 429 ? 'rate_limit_error' : status < 500 ? 'invalid_request_error' : 'server_error';
  return { status, retryAfter, body: { error: { message, type, param: null, code } } };
}

@Catch()
export class OpenAiErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const { status, retryAfter, body } = toOpenAiError(error);
    if (retryAfter !== undefined && retryAfter !== '') reply.header('retry-after', retryAfter);
    void reply.code(status).send(body);
  }
}

function isClientError(error: unknown): error is Error & { statusCode: number } {
  const status = error instanceof Error && (error as { statusCode?: unknown }).statusCode;
  return typeof status === 'number' && status >= 400 && status < 500;
}
