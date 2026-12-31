import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { DataSource } from 'typeorm';
import { ApiKeyEntity, AppEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { hashKey, readBearer } from './api-key.js';

export type AppRequest = FastifyRequest & { gatewayApp: AppEntity };

/** Finds the app that owns the API key and attaches it to the request. */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly db: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AppRequest>();
    const key = readBearer(req.headers.authorization);
    const app = key && (await this.findApp(hashKey(key)));
    if (!app) throw new GatewayError(401, 'invalid_api_key', 'Missing, unknown, expired or revoked API key');
    req.gatewayApp = app;
    return true;
  }

  private findApp(keyHash: string): Promise<AppEntity | null> {
    return this.db
      .getRepository(AppEntity)
      .createQueryBuilder('app')
      .innerJoin(ApiKeyEntity, 'key', 'key.app_id = app.id')
      .where('key.key_hash = :keyHash', { keyHash })
      .andWhere('key.revoked_at IS NULL')
      .andWhere('(key.expires_at IS NULL OR key.expires_at > now())')
      .getOne();
  }
}
