import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import type { AppEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { MetricsService } from '../metrics/metrics.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { hashKey, readBearer } from './api-key.js';

export type AppRequest = FastifyRequest & { gatewayApp: AppEntity };

/** Finds the app that owns the API key and attaches it to the request. */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly settings: SettingsService,
    private readonly metrics: MetricsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AppRequest>();
    const key = readBearer(req.headers.authorization);
    const app = key && (await this.settings.appForKey(hashKey(key)));
    if (!app) {
      // Counted but not saved, so strangers cannot fill the database.
      this.metrics.refusedKey();
      throw new GatewayError(401, 'invalid_api_key', 'Missing, unknown, expired or revoked API key');
    }
    req.gatewayApp = app;
    return true;
  }
}
