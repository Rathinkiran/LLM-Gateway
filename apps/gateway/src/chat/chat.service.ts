import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AdmissionService } from '../admission/admission.service.js';
import { CONFIG, type Config } from '../config.js';
import type { AppEntity, ModelEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { costOf, maxCostOf, nanoToUsd, type Cost } from '../limits/cost.js';
import { LimitsService, type Reservation } from '../limits/limits.service.js';
import { LocalLimits } from '../limits/local-limits.js';
import { ProviderFactory } from '../providers/provider.factory.js';
import {
  ProviderError,
  type ChatChunk,
  type ChatRequest,
  type ChatResponse,
  type ProviderErrorType,
} from '../providers/provider.js';
import { BreakerService } from '../reliability/breaker.service.js';
import { breakerResult, retryDelay, shouldTryNextModel } from '../reliability/retry.js';
import { RouterService } from '../router/router.service.js';
import { pause } from '../timing.js';
import { UsageService, type AttemptLog } from '../usage/usage.service.js';
import type { ParsedRequest } from './parse-chat-request.js';

const NOTHING: Cost = { tokens: 0, nanoUsd: 0 };

/** Failures where the model did no work, so nothing is charged. After any other, the real cost is unknown. */
const FREE = new Set<string>([
  'rate_limited',
  'server_error',
  'connection',
  'bad_request',
  'auth',
  'model_not_found',
] satisfies ProviderErrorType[]);

export interface AnsweredBy {
  model: string;
  /** True if this was not the first choice. */
  fallback: boolean;
}

/** Receives a streamed reply. start() is called once, just before the first chunk. */
export interface StreamSink {
  start(by: AnsweredBy): void;
  write(chunk: ChatChunk, signal: AbortSignal): Promise<void>;
}

/** Everything one request keeps between its model calls. */
interface Run {
  app: AppEntity;
  requestId: string;
  req: ChatRequest;
  models: ModelEntity[];
  startedAt: number;
  /** Aborts when the app disconnects or the deadline passes. */
  signal: AbortSignal;
  sink?: StreamSink;
  /** The app has received part of an answer, so no other model may take over. */
  streaming: boolean;
  firstTokenMs: number | null;
  reservations: number;
  localNano: number;
  spentNano: number;
  attempts: AttemptLog[];
}

@Injectable()
export class ChatService {
  constructor(
    private readonly router: RouterService,
    private readonly providers: ProviderFactory,
    private readonly limits: LimitsService,
    private readonly localLimits: LocalLimits,
    private readonly admission: AdmissionService,
    private readonly breaker: BreakerService,
    private readonly usage: UsageService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Answers a request. With a sink, the reply is streamed into it, and the result has no `response`. */
  async answer(
    app: AppEntity,
    requestId: string,
    { req, includeUsage }: ParsedRequest,
    disconnected: AbortSignal,
    sink?: StreamSink,
  ): Promise<{ by: AnsweredBy; response?: ChatResponse }> {
    const startedAt = performance.now();
    const createdAt = new Date();
    const { models, reason } = await this.router.route(req);

    const deadline = new AbortController();
    const deadlineTimer = setTimeout(
      () => deadline.abort(new GatewayError(504, 'deadline_exceeded', 'No model finished in time')),
      this.config.requestDeadlineMs,
    );
    const run: Run = {
      app,
      requestId,
      req,
      models,
      startedAt,
      signal: AbortSignal.any([disconnected, deadline.signal]),
      sink: sink && (includeUsage ? sink : withoutUsage(sink)),
      streaming: false,
      firstTokenMs: null,
      reservations: 0,
      localNano: 0,
      spentNano: 0,
      attempts: [],
    };

    const failures: string[] = [];
    let result: { model: ModelEntity; response?: ChatResponse; usage?: ChatResponse['usage'] } | undefined;
    let errorType: string | null = null;
    try {
      result = await this.tryModels(run, failures);
      return { by: answeredBy(run, result.model), response: result.response };
    } catch (error) {
      errorType = errorTypeOf(error);
      throw error;
    } finally {
      clearTimeout(deadlineTimer);
      const saved = this.usage.record(
        {
          id: requestId,
          appId: app.id,
          promptHash: createHash('sha256').update(JSON.stringify(req.messages)).digest('hex'),
          tier: (result?.model ?? models[0]).tier,
          routeReason: [reason, ...failures].join('; '),
          finalModelId: result?.model.id ?? null,
          cacheHit: false,
          status: result ? 'success' : 'error',
          errorType,
          inputTokens: result?.usage?.prompt_tokens ?? 0,
          outputTokens: result?.usage?.completion_tokens ?? 0,
          estimatedCost: nanoToUsd(run.spentNano),
          latencyMs: msSince(startedAt),
          firstTokenMs: run.firstTokenMs,
          createdAt,
        },
        run.attempts,
      );
      if (run.localNano > 0) {
        void saved.then((ok) => ok && this.localLimits.saved(app.id, run.localNano));
      }
    }
  }

  /** Tries each model in order, with at most one retry each, until one answers. */
  private async tryModels(run: Run, failures: string[]) {
    let lastError: unknown;
    let retryAfter = Infinity;
    for (const model of run.models) {
      for (let retries = 0; ; retries++) {
        try {
          return { model, ...(await this.callModel(run, model)) };
        } catch (error) {
          if (run.streaming || !shouldTryNextModel(error)) throw error;
          run.signal.throwIfAborted();
          lastError = error;
          const wait = retryDelay(error, retries);
          if (wait === undefined || wait >= this.msLeft(run)) break;
          await pause(wait, run.signal);
        }
      }
      const wait = lastError instanceof GatewayError ? lastError.retryAfterSeconds : undefined;
      retryAfter = Math.min(retryAfter, wait ?? 1);
      failures.push(`${model.name} failed: ${errorTypeOf(lastError)}`);
    }
    // With a single model, its own error says more than "all models failed".
    if (run.models.length === 1) throw lastError;
    throw new GatewayError(503, 'all_models_failed', 'No model could answer this request right now', retryAfter);
  }

  /** One call to one model: reserve, take a slot, call, then give back the slot and the unused reservation. */
  private async callModel(run: Run, model: ModelEntity) {
    // Checked before the queue, so nobody waits for a model that is known to be failing.
    await this.breaker.check(model);
    const callId = `${run.requestId}:${run.reservations}`;
    const max = maxCostOf(model, run.req);
    const reservation = await this.limits.reserve(run.app, callId, max, run.reservations === 0);
    run.reservations++;

    let used = NOTHING;
    try {
      const release = await this.admission.acquire(model, callId, this.msLeft(run), run.signal);
      try {
        // Checked again, because the model may have failed while this request waited.
        await this.breaker.check(model, callId);
        const attempt = this.startAttempt(run, model);
        const attemptStartedAt = performance.now();
        try {
          const { response, usage } = await this.send(run, model);
          attempt.status = 'success';
          attempt.inputTokens = usage?.prompt_tokens ?? 0;
          attempt.outputTokens = usage?.completion_tokens ?? 0;
          used = usage ? costOf(model, usage.prompt_tokens, usage.completion_tokens) : max;
          await this.breaker.report(model, callId, 'success');
          return { response, usage };
        } catch (error) {
          attempt.errorType = errorTypeOf(error);
          if (run.streaming || !FREE.has(attempt.errorType)) used = max;
          await this.breaker.report(model, callId, breakerResult(error));
          throw error;
        } finally {
          attempt.latencyMs = msSince(attemptStartedAt);
        }
      } finally {
        await release();
      }
    } finally {
      await this.settle(run, reservation, used);
    }
  }

  private async send(run: Run, model: ModelEntity) {
    const provider = this.providers.create(model);
    const tooSlow = new AbortController();
    // A model that got less than its normal time because of the deadline is not at fault: the deadline fires first.
    const timer = setTimeout(
      () => tooSlow.abort(new ProviderError('timeout', `${model.name} did not answer in time`)),
      this.config.providerTimeoutMs,
    );
    const signal = AbortSignal.any([run.signal, tooSlow.signal]);
    try {
      if (!run.sink) {
        const response = await provider.chat(run.req, signal);
        return { response, usage: response.usage };
      }

      let usage: ChatResponse['usage'];
      const held: ChatChunk[] = [];
      for await (const chunk of provider.stream(run.req, signal)) {
        usage = chunk.usage ?? usage;
        held.push(chunk);
        // Until there is real output, nothing is sent and another model can still take over.
        if (!run.streaming && !hasOutput(chunk)) continue;
        if (!run.streaming) {
          clearTimeout(timer);
          run.streaming = true;
          run.firstTokenMs = msSince(run.startedAt);
          run.sink.start(answeredBy(run, model));
        }
        for (const ready of held.splice(0)) await run.sink.write(ready, run.signal);
      }
      return { response: undefined, usage };
    } finally {
      clearTimeout(timer);
    }
  }

  private startAttempt(run: Run, model: ModelEntity): AttemptLog {
    const attempt: AttemptLog = {
      modelId: model.id,
      attemptNo: run.attempts.length + 1,
      status: 'error',
      errorType: null,
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: new Date(),
    };
    run.attempts.push(attempt);
    return attempt;
  }

  private async settle(run: Run, reservation: Reservation, used: Cost): Promise<void> {
    run.spentNano += used.nanoUsd;
    if (reservation.local) run.localNano += used.nanoUsd;
    await this.limits.settle(reservation, used);
  }

  private msLeft(run: Run): number {
    return Math.max(0, run.startedAt + this.config.requestDeadlineMs - performance.now());
  }
}

const msSince = (start: number) => Math.round(performance.now() - start);
const answeredBy = (run: Run, model: ModelEntity) => ({ model: model.name, fallback: model !== run.models[0] });

/** True once a chunk carries text, thinking or a tool call, or ends the reply. The first chunk often has only a role. */
function hasOutput(chunk: ChatChunk): boolean {
  return chunk.choices.some(
    ({ delta = {}, finish_reason }) =>
      finish_reason || Object.entries(delta).some(([name, value]) => name !== 'role' && value !== null && value !== ''),
  );
}

/** The gateway always asks the model for usage. An app that did not ask must not see it. */
function withoutUsage(sink: StreamSink): StreamSink {
  return {
    start: (by) => sink.start(by),
    write: async ({ usage, ...chunk }, signal) => {
      if (chunk.choices.length > 0) await sink.write(chunk, signal);
    },
  };
}

function errorTypeOf(error: unknown): string {
  if (error instanceof ProviderError) return error.type;
  if (error instanceof GatewayError) return error.code;
  return 'internal';
}
