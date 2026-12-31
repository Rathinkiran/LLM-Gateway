import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AttemptEntity, RequestEntity, type ModelEntity } from '../db/entities.js';

export type RequestLog = Omit<RequestEntity, 'createdAt'>;
export type AttemptLog = Omit<AttemptEntity, 'id' | 'requestId' | 'createdAt'>;

@Injectable()
export class UsageService implements OnModuleDestroy {
  private readonly logger = new Logger(UsageService.name);
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly db: DataSource) {}

  /**
   * Saves the log without making the app wait. A failed write is reported but never loses the answer.
   * BullMQ replaces this in week 3, so logs survive a PostgreSQL outage.
   */
  record(request: RequestLog, attempts: AttemptLog[]): void {
    const write = this.save(request, attempts)
      .catch((error: Error) => this.logger.error(`Could not save request ${request.id}: ${error.message}`))
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
  }

  /** Waits for unfinished writes. */
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  onModuleDestroy(): Promise<void> {
    return this.flush();
  }

  private async save(request: RequestLog, attempts: AttemptLog[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(RequestEntity, request);
      await tx.insert(
        AttemptEntity,
        attempts.map((attempt) => ({ ...attempt, requestId: request.id })),
      );
    });
  }
}

/** Cost in USD at the model's reference price. */
export function estimateCost(
  model: Pick<ModelEntity, 'inputPrice' | 'outputPrice'>,
  inputTokens: number,
  outputTokens: number,
): string {
  const cost = (inputTokens * Number(model.inputPrice) + outputTokens * Number(model.outputPrice)) / 1_000_000;
  return cost.toFixed(10);
}
