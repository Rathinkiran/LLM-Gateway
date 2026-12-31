import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { CONFIG, type Config } from '../config.js';
import { ModelEntity } from '../db/entities.js';
import { ProviderFactory } from '../providers/provider.factory.js';
import { ProviderError, type ChatRequest, type ChatResponse } from '../providers/provider.js';
import { estimateCost, UsageService } from '../usage/usage.service.js';

@Injectable()
export class ChatService {
  constructor(
    private readonly db: DataSource,
    private readonly providers: ProviderFactory,
    private readonly usage: UsageService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async complete(requestId: string, req: ChatRequest): Promise<ChatResponse> {
    const { model, reason } = await this.pickModel(req.model);
    const provider = this.providers.create(model);

    const startedAt = performance.now();
    let response: ChatResponse | undefined;
    let errorType: string | null = null;
    try {
      response = await provider.chat(req, AbortSignal.timeout(this.config.providerTimeoutMs));
      return response;
    } catch (error) {
      errorType = error instanceof ProviderError ? error.type : 'internal';
      throw error;
    } finally {
      const latencyMs = Math.round(performance.now() - startedAt);
      const status = response ? 'success' : 'error';
      const inputTokens = response?.usage.prompt_tokens ?? 0;
      const outputTokens = response?.usage.completion_tokens ?? 0;
      this.usage.record(
        {
          id: requestId,
          appId: null,
          promptHash: createHash('sha256').update(JSON.stringify(req.messages)).digest('hex'),
          tier: model.tier,
          routeReason: reason,
          finalModelId: response ? model.id : null,
          cacheHit: false,
          status,
          inputTokens,
          outputTokens,
          estimatedCost: estimateCost(model, inputTokens, outputTokens),
          latencyMs,
          firstTokenMs: null,
        },
        [{ modelId: model.id, attemptNo: 1, status, errorType, latencyMs, inputTokens, outputTokens }],
      );
    }
  }

  private async pickModel(requested: string): Promise<{ model: ModelEntity; reason: string }> {
    const auto = requested === 'auto';
    const name = auto ? this.config.defaultModel : requested;
    const model = await this.db.getRepository(ModelEntity).findOneBy({ name, enabled: true });
    if (!model) throw new NotFoundException(`Model "${name}" does not exist or is turned off`);
    return { model, reason: auto ? 'auto: default model' : 'named by app' };
  }
}
