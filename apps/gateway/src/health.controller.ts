import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { RedisService } from './redis.js';
import { within } from './timing.js';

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

  /** Fails only when both are down, because the gateway still answers with one of them. */
  @Get('ready')
  async ready() {
    const isUp = (check: Promise<unknown>) => within(1000, check).then(() => true, () => false);
    const [postgres, redis] = await Promise.all([isUp(this.db.query('SELECT 1')), isUp(this.redis.ping())]);
    if (!postgres && !redis) throw new ServiceUnavailableException('PostgreSQL and Redis are not reachable');
    const word = (up: boolean) => (up ? 'up' : 'down');
    return { status: postgres && redis ? 'ok' : 'degraded', postgres: word(postgres), redis: word(redis) };
  }
}
