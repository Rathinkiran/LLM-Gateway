import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { IsNull, DataSource } from 'typeorm';
import { AdminGuard } from '../auth/admin.guard.js';
import { newApiKey } from '../auth/api-key.js';
import { ApiKeyEntity, AppEntity, ModelEntity } from '../db/entities.js';
import { serversOf } from '../balancing/balancer.service.js';
import { BreakerService } from '../reliability/breaker.service.js';
import { optionalBoolean, optionalDate, optionalNumber, readObject } from './read-body.js';

const MAX_INT = 2_147_483_647;

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  constructor(
    private readonly db: DataSource,
    private readonly breaker: BreakerService,
  ) {}

  @Post('apps')
  async createApp(@Body() raw: unknown) {
    const body = readObject(raw, ['name', 'requests_per_min', 'tokens_per_min', 'monthly_budget', 'cache_enabled']);
    if (typeof body.name !== 'string' || !body.name.trim()) throw new BadRequestException('"name" is required');
    const app = await this.db.getRepository(AppEntity).save({
      name: body.name.trim(),
      requestsPerMin: optionalNumber(body, 'requests_per_min', { min: 1, max: MAX_INT, whole: true }) ?? 60,
      tokensPerMin: optionalNumber(body, 'tokens_per_min', { min: 1, max: MAX_INT, whole: true }) ?? 100_000,
      monthlyBudget: String(optionalNumber(body, 'monthly_budget', { min: 0, max: 1_000_000 }) ?? 1),
      cacheEnabled: optionalBoolean(body, 'cache_enabled') ?? true,
    });
    return {
      id: app.id,
      name: app.name,
      requests_per_min: app.requestsPerMin,
      tokens_per_min: app.tokensPerMin,
      monthly_budget: Number(app.monthlyBudget),
      cache_enabled: app.cacheEnabled,
    };
  }

  /** The only time the full key is ever shown. */
  @Post('apps/:id/keys')
  async createKey(@Param('id', ParseUUIDPipe) appId: string, @Body() raw: unknown) {
    const expiresAt = optionalDate(readObject(raw ?? {}, ['expires_at']), 'expires_at') ?? null;
    if (!(await this.db.getRepository(AppEntity).existsBy({ id: appId }))) throw new NotFoundException('No such app');
    const { key, keyHash, prefix } = newApiKey();
    const saved = await this.db.getRepository(ApiKeyEntity).save({ appId, keyHash, prefix, expiresAt });
    return { id: saved.id, app_id: appId, key, prefix, expires_at: expiresAt };
  }

  @Delete('apps/:id/keys/:keyId')
  @HttpCode(204)
  async revokeKey(@Param('id', ParseUUIDPipe) appId: string, @Param('keyId', ParseUUIDPipe) keyId: string) {
    const result = await this.db
      .getRepository(ApiKeyEntity)
      .update({ id: keyId, appId, revokedAt: IsNull() }, { revokedAt: new Date() });
    if (!result.affected) throw new NotFoundException('No such active key');
  }

  @Patch('models/:id')
  async updateModel(@Param('id', ParseUUIDPipe) id: string, @Body() raw: unknown) {
    const enabled = optionalBoolean(readObject(raw, ['enabled']), 'enabled');
    if (enabled === undefined) throw new BadRequestException('"enabled" is required');
    const result = await this.db.getRepository(ModelEntity).update({ id }, { enabled });
    if (!result.affected) throw new NotFoundException('No such model');
    return { id, enabled };
  }

  /** Models with their IDs, needed to turn one on or off, and whether each server is paused after failures. */
  @Get('models')
  async models() {
    const models = await this.db.getRepository(ModelEntity).find({ order: { name: 'ASC' } });
    return Promise.all(
      models.map(async (model) => ({
        id: model.id,
        name: model.name,
        provider: model.provider,
        tier: model.tier,
        max_slots: model.maxSlots,
        enabled: model.enabled,
        servers: await Promise.all(
          serversOf(model).map(async (server) => ({ url: server.url, breaker: await this.breaker.state(server) })),
        ),
      })),
    );
  }

  @Get('usage')
  usage(@Query('days') days = '30') {
    const count = Number(days);
    if (!Number.isInteger(count) || count < 1 || count > 366) {
      throw new BadRequestException('"days" must be a whole number from 1 to 366');
    }
    return this.db.query(
      `SELECT to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
              a.name AS app,
              m.name AS model,
              count(*)::int AS requests,
              (count(*) FILTER (WHERE r.status = 'error'))::int AS errors,
              (count(*) FILTER (WHERE r.cache_hit))::int AS cache_hits,
              sum(r.input_tokens)::float8 AS input_tokens,
              sum(r.output_tokens)::float8 AS output_tokens,
              sum(r.estimated_cost)::float8 AS estimated_cost
       FROM requests r
       LEFT JOIN apps a ON a.id = r.app_id
       LEFT JOIN models m ON m.id = r.final_model_id
       WHERE r.created_at > now() - make_interval(days => $1)
       GROUP BY 1, r.app_id, a.name, m.name
       ORDER BY 1 DESC, a.name, m.name`,
      [count],
    );
  }
}
