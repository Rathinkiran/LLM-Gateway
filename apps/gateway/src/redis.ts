import { Inject, Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { Redis } from 'ioredis';
import { CONFIG, type Config } from './config.js';
import { CoolOff, describeError } from './timing.js';

type Arg = string | number;

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis;
  private readonly coolOff = new CoolOff();

  constructor(@Inject(CONFIG) config: Config) {
    // Fail fast instead of queueing commands, so an outage gives a quick error and not a hanging request.
    this.client = new Redis(config.redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: 1000,
    });
    this.client.on('error', (error: Error) => this.logger.error(`Redis: ${describeError(error)}`));
  }

  async onModuleInit(): Promise<void> {
    await this.client.connect();
  }

  onApplicationShutdown(): void {
    this.client.disconnect();
  }

  /** Runs a Lua script. Redis runs each script as one step, so nothing can happen in the middle of it. */
  run(script: string, keys: string[], args: Arg[]): Promise<unknown> {
    return this.coolOff.run(() => this.client.eval(script, keys.length, ...keys, ...args));
  }

  get available(): boolean {
    return this.client.status === 'ready' && !this.coolOff.active;
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }
}
