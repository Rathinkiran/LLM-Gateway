import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ApiKeyEntity, AppEntity, ModelEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { CoolOff, within } from '../timing.js';

const KEEP_MS = 60_000;

/**
 * Reads apps and models. The last answer is kept for 60 seconds and used only when PostgreSQL fails,
 * so a revoked key stops working at once in normal use.
 */
@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);
  private readonly kept = new Map<string, { value: unknown; at: number }>();
  private readonly coolOff = new CoolOff();

  constructor(private readonly db: DataSource) {}

  /** The app that owns this key, or null if the key is unknown, revoked or expired. */
  async appForKey(keyHash: string): Promise<AppEntity | null> {
    const found = await this.read(`key:${keyHash}`, async () => {
      const key = await this.db.getRepository(ApiKeyEntity).findOneBy({ keyHash });
      const app = key && !key.revokedAt && (await this.db.getRepository(AppEntity).findOneBy({ id: key.appId }));
      return app ? { app, expiresAt: key.expiresAt } : null;
    });
    if (!found || (found.expiresAt && found.expiresAt.getTime() <= Date.now())) return null;
    return found.app;
  }

  enabledModels(): Promise<ModelEntity[]> {
    return this.read('models', () => this.db.getRepository(ModelEntity).findBy({ enabled: true }));
  }

  private async read<T>(name: string, query: () => Promise<T>): Promise<T> {
    try {
      const value = await this.coolOff.run(() => within(1000, query()));
      if (value === null) this.kept.delete(name);
      else this.kept.set(name, { value, at: performance.now() });
      return value;
    } catch (error) {
      const kept = this.kept.get(name);
      if (kept && performance.now() - kept.at < KEEP_MS) return kept.value as T;
      this.logger.error(`Could not read settings: ${(error as Error).message}`);
      throw new GatewayError(503, 'settings_unavailable', 'API keys cannot be checked right now', 1);
    }
  }
}
