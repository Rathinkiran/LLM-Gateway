import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Redis } from 'ioredis';
import { CONFIG, type Config } from './config.js';

type Arg = string | number;

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis;

  constructor(@Inject(CONFIG) config: Config) {
    // Fail fast instead of queueing commands, so an outage gives a quick error and not a hanging request.
    this.client = new Redis(config.redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: 2000,
    });
    this.client.on('error', (error: Error) => this.logger.error(`Redis: ${error.message}`));
  }

  async onModuleInit(): Promise<void> {
    await this.client.connect();
  }

  onApplicationShutdown(): void {
    this.client.disconnect();
  }

  /** Runs a Lua script. Redis runs each script as one step, so nothing can happen in the middle of it. */
  run(script: string, keys: string[], args: Arg[]): Promise<unknown> {
    return this.client.eval(script, keys.length, ...keys, ...args);
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }
}
