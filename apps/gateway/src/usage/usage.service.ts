import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { setTimeout as sleep } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { CONFIG, type Config } from '../config.js';
import { AttemptEntity, RequestEntity } from '../db/entities.js';
import { RedisService } from '../redis.js';
import { describeError, within } from '../timing.js';

export type RequestLog = RequestEntity;
export type AttemptLog = Omit<AttemptEntity, 'id' | 'requestId'>;
interface Entry {
  request: RequestLog;
  attempts: AttemptLog[];
}

export const USAGE_QUEUE = 'usage-log';

/** Logs kept in memory while both stores are down. More than this are dropped, so memory cannot run out. */
const MAX_HELD = 10_000;

/**
 * Saves logs in the background through a Redis queue, so they survive a PostgreSQL outage.
 * If Redis is down, they go straight to PostgreSQL. If both are down, they wait in memory.
 */
@Injectable()
export class UsageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(UsageService.name);
  private readonly pending = new Set<Promise<boolean>>();
  private readonly connections: Redis[] = [];
  private queue: Queue<Entry>;
  private worker: Worker<Entry>;
  private closing = false;

  constructor(
    private readonly db: DataSource,
    private readonly redis: RedisService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit(): void {
    this.queue = new Queue(USAGE_QUEUE, { connection: this.connect({ enableOfflineQueue: false }) });
    this.worker = new Worker(USAGE_QUEUE, (job) => this.saveJob(job), {
      connection: this.connect({}),
      concurrency: 5,
      settings: { backoffStrategy: (attemptsMade) => Math.min(30_000, 500 * 2 ** Math.min(attemptsMade, 10)) },
    });
    this.queue.on('error', () => {}); // RedisService already reports connection errors.
    this.worker.on('error', () => {});
    this.worker.on('failed', (job, error) => {
      // Once per request, not once per try.
      if (job?.attemptsMade === 1) this.logger.warn(`Request ${job.id} is not saved yet: ${describeError(error)}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    await this.flush();
    // Unfinished jobs stay in Redis for the next gateway.
    await within(5000, Promise.all([this.worker.close(), this.queue.close()])).catch(() => {});
    for (const connection of this.connections) connection.disconnect();
  }

  /** Never throws. Resolves to true once the log is in PostgreSQL or safely queued. */
  record(request: RequestLog, attempts: AttemptLog[]): Promise<boolean> {
    const write = this.store({ request, attempts }).finally(() => this.pending.delete(write));
    this.pending.add(write);
    return write;
  }

  /** Waits until every log is queued or saved. */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  private async store(entry: Entry): Promise<boolean> {
    for (;;) {
      try {
        await (this.redis.available ? this.enqueue(entry).catch(() => this.save(entry)) : this.save(entry));
        return true;
      } catch (error) {
        if (this.closing || this.pending.size > MAX_HELD) {
          this.logger.error(`Lost the log of request ${entry.request.id}: ${describeError(error)}`);
          return false;
        }
      }
      await sleep(1000);
    }
  }

  private async enqueue(entry: Entry): Promise<void> {
    const job = this.queue.add('save', entry, {
      jobId: entry.request.id,
      attempts: Number.MAX_SAFE_INTEGER,
      backoff: { type: 'custom' },
      removeOnComplete: true,
      removeOnFail: 1000,
    });
    await within(1000, job);
  }

  private async saveJob(job: Job<Entry>): Promise<void> {
    try {
      await this.save(job.data);
    } catch (error) {
      // Classes 22 and 23 mean PostgreSQL refused the data itself, so trying again cannot help.
      if (/^2[23]/.test(String((error as { code?: unknown }).code))) throw new UnrecoverableError((error as Error).message);
      throw error;
    }
  }

  /** Safe to run twice for the same request. */
  private async save({ request, attempts }: Entry): Promise<void> {
    await this.db.transaction(async (tx) => {
      const inserted = await tx
        .createQueryBuilder()
        .insert()
        .into(RequestEntity)
        .values({ ...request, createdAt: new Date(request.createdAt) })
        .orIgnore()
        .returning('id')
        .execute();
      if (inserted.raw.length === 0 || attempts.length === 0) return;
      await tx.insert(
        AttemptEntity,
        attempts.map((attempt) => ({ ...attempt, createdAt: new Date(attempt.createdAt), requestId: request.id })),
      );
    });
  }

  private connect(options: { enableOfflineQueue?: boolean }): Redis {
    const connection = new Redis(this.config.redisUrl, { maxRetriesPerRequest: null, ...options });
    connection.on('error', () => {});
    this.connections.push(connection);
    return connection;
  }
}
