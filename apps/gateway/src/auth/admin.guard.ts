import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { CONFIG, type Config } from '../config.js';
import { GatewayError } from '../gateway-error.js';
import { hashKey, readBearer } from './api-key.js';

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  canActivate(context: ExecutionContext): boolean {
    const key = readBearer(context.switchToHttp().getRequest<FastifyRequest>().headers.authorization) ?? '';
    // Hashing first gives equal lengths, which timingSafeEqual needs.
    if (!timingSafeEqual(Buffer.from(hashKey(key)), Buffer.from(hashKey(this.config.adminApiKey)))) {
      throw new GatewayError(401, 'invalid_admin_key', 'Missing or wrong admin key');
    }
    return true;
  }
}
