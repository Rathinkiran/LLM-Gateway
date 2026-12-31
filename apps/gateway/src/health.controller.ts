import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RedisService } from './redis.js';

@Controller('health')
export class HealthController {
  constructor(
    private readonly db: DataSource,
    private readonly redis: RedisService,
  ) {}

  @Get('live')
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  async ready() {
    try {
      await Promise.all([this.db.query('SELECT 1'), this.redis.ping()]);
    } catch {
      throw new ServiceUnavailableException('PostgreSQL or Redis is not reachable');
    }
    return { status: 'ok' };
  }
}
