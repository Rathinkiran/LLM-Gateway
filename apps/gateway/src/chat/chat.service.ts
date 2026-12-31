import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AdmissionService } from '../admission/admission.service.js';
import { CONFIG, type Config } from '../config.js';
import { ModelEntity, type AppEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { costOf, maxCostOf, nanoToUsd, type Cost } from '../limits/cost.js';
import { LimitsService } from '../limits/limits.service.js';
import { ProviderFactory } from '../providers/provider.factory.js';
import { ProviderError, type ChatResponse, type ProviderErrorType } from '../providers/provider.js';
import { UsageService, type AttemptLog } from '../usage/usage.service.js';
import { parseChatRequest } from './parse-chat-request.js';

const NOTHING: Cost = { tokens: 0, nanoUsd: 0 };

/** Failures where the model may already have done the work, so the whole reservation is charged. */
const COST_UNKNOWN = new Set<string>(['timeout', 'invalid_response'] satisfies ProviderErrorType[]);

@Injectable()
export class ChatService {
  constructor(
    private readonly db: DataSource,
    private readonly providers: ProviderFactory,
    private readonly limits: LimitsService,
    private readonly admission: AdmissionService,
    private readonly usage: UsageService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async complete(app: AppEntity, requestId: string, body: unknown): Promise<ChatResponse> {
    const startedAt = performance.now();
    const req = parseChatRequest(body, this.config.defaultMaxTokens);
    const { model, reason } = await this.pickModel(req.model);
    const provider = this.providers.create(model);
    const reservation = await this.limits.reserve(app, requestId, maxCostOf(model, req));

    const attempts: AttemptLog[] = [];
    let response: ChatResponse | undefined;
    let used = NOTHING;
    let errorType: string | null = null;
    try {
      response = await this.admission.withSlot(model, requestId, async () => {
        const attemptStartedAt = performance.now();
        const attempt: AttemptLog = {
          modelId: model.id,
          attemptNo: 1,
          status: 'error',
          errorType: null,
          latencyMs: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
        attempts.push(attempt);
        try {
          const answer = await provider.chat(req, AbortSignal.timeout(this.config.providerTimeoutMs));
          attempt.status = 'success';
          attempt.inputTokens = answer.usage?.prompt_tokens ?? 0;
          attempt.outputTokens = answer.usage?.completion_tokens ?? 0;
          return answer;
        } catch (error) {
          attempt.errorType = errorTypeOf(error);
          throw error;
        } finally {
          attempt.latencyMs = msSince(attemptStartedAt);
        }
      });
      // Without a usage report the real cost is unknown, so the whole reservation is charged.
      used = response.usage
        ? costOf(model, response.usage.prompt_tokens, response.usage.completion_tokens)
        : reservation.reserved;
      return response;
    } catch (error) {
      errorType = errorTypeOf(error);
      if (COST_UNKNOWN.has(errorType)) used = reservation.reserved;
      throw error;
    } finally {
      await this.limits.settle(reservation, used);
      this.usage.record(
        {
          id: requestId,
          appId: app.id,
          promptHash: createHash('sha256').update(JSON.stringify(req.messages)).digest('hex'),
          tier: model.tier,
          routeReason: reason,
          finalModelId: response ? model.id : null,
          cacheHit: false,
          status: response ? 'success' : 'error',
          errorType,
          inputTokens: response?.usage?.prompt_tokens ?? 0,
          outputTokens: response?.usage?.completion_tokens ?? 0,
          estimatedCost: nanoToUsd(used.nanoUsd),
          latencyMs: msSince(startedAt),
          firstTokenMs: null,
        },
        attempts,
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

const msSince = (start: number) => Math.round(performance.now() - start);

function errorTypeOf(error: unknown): string {
  if (error instanceof ProviderError) return error.type;
  if (error instanceof GatewayError) return error.code;
  return 'internal';
}
