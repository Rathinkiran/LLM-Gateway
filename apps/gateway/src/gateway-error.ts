import { HttpException } from '@nestjs/common';

/** An error raised by the gateway itself, with a code apps can act on. */
export class GatewayError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message, status);
  }
}
