import { HttpException, Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AdmissionService } from '../admission/admission.service.js';
import { BalancerService } from '../balancing/balancer.service.js';
import { CacheService, type CacheOptions, type Flight, type SavedAnswer } from '../cache/cache.service.js';
import { SimilarService, type Similar } from '../cache/similar.service.js';
import { CONFIG, type Config } from '../config.js';
import type { AppEntity, ModelEntity } from '../db/entities.js';
import { GatewayError } from '../gateway-error.js';
import { costOf, maxCostOf, nanoToUsd, type Cost } from '../limits/cost.js';
import { LimitsService, type Reservation } from '../limits/limits.service.js';
import { LocalLimits } from '../limits/local-limits.js';
import { MetricsService, type RequestMetrics } from '../metrics/metrics.service.js';
import { joinChunks, splitIntoChunks } from '../providers/chunks.js';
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
import { orAbort, pause } from '../timing.js';
import { UsageService, type AttemptLog, type RequestLog } from '../usage/usage.service.js';
import { repairRequest, wasCutOff, type AnswerCheck } from '../validation/json-check.js';
import type { ParsedRequest } from './parse-chat-request.js';

/** Includes the wait for a slot. A slower check would take away the time that a similar answer saves. */
const SIMILAR_CHECK_MS = 2000;

const NOTHING: Cost = { tokens: 0, nanoUsd: 0 };

const EMPTY_LOG = {
  tier: null,
  finalModelId: null,
  cacheHit: false,
  inputTokens: 0,
  outputTokens: 0,
  estimatedCost: '0',
  latencyMs: 0,
  firstTokenMs: null,
} satisfies Partial<RequestLog>;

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
  /** "similar" if it is the answer to a similar question. "skip" if the cache must not be used, or Redis is down. */
  cache: 'hit' | 'similar' | 'miss' | 'skip';
  /** Why this model, as saved in requests.route_reason. */
  reason: string;
}

/** A complete, checked answer. */
interface Answer {
  model: Pick<ModelEntity, 'id' | 'name' | 'tier'>;
  response: ChatResponse;
  /** Already sent to the app, piece by piece. */
  sent: boolean;
}

/** What one model call gave. "unsure" means the model was stopped after its first word. */
type CallOutcome = { response: ChatResponse; sent: boolean } | 'unsure';

interface Failure {
  model: string;
  reason: string;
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
  check?: AnswerCheck;
  models: ModelEntity[];
  /** The model that compared this question with an earlier one. */
  checker?: ModelEntity;
  /** Why the models are in this order. */
  reason: string;
  /** Set until the first model's first word is checked. */
  minFirstLogprob?: number;
  startedAt: number;
  /** Aborts when the app disconnects or the deadline passes. */
  signal: AbortSignal;
  sink?: StreamSink;
  cache: AnsweredBy['cache'];
  /** The app has received part of an answer, so no other model may take over. */
  streaming: boolean;
  firstTokenMs: number | null;
  /** The request already counts towards the app's request limit. */
  counted: boolean;
  /** A retry avoids this server if the model has others. */
  lastServerId?: string;
  calls: number;
  localNano: number;
  spentNano: number;
  attempts: AttemptLog[];
  failures: Failure[];
}

@Injectable()
export class ChatService {
  constructor(
    private readonly router: RouterService,
    private readonly providers: ProviderFactory,
    private readonly limits: LimitsService,
    private readonly localLimits: LocalLimits,
    private readonly admission: AdmissionService,
    private readonly balancer: BalancerService,
    private readonly breaker: BreakerService,
    private readonly cache: CacheService,
    private readonly similar: SimilarService,
    private readonly usage: UsageService,
    private readonly metrics: MetricsService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Answers a request. With a sink, the reply is streamed into it, and the result has no `response`. */
  async answer(
    app: AppEntity,
    requestId: string,
    { req, includeUsage, check }: ParsedRequest,
    cacheOptions: CacheOptions,
    disconnected: AbortSignal,
    sink?: StreamSink,
  ): Promise<{ by: AnsweredBy; response?: ChatResponse }> {
    const createdAt = new Date();
    const deadline = new AbortController();
    const deadlineTimer = setTimeout(
      () => deadline.abort(new GatewayError(504, 'deadline_exceeded', 'No model finished in time')),
      this.config.requestDeadlineMs,
    );
    const run: Run = {
      app,
      requestId,
      req,
      check,
      models: [],
      reason: 'not routed',
      startedAt: performance.now(),
      signal: AbortSignal.any([disconnected, deadline.signal]),
      sink: sink && (includeUsage ? sink : withoutUsage(sink)),
      cache: 'skip',
      streaming: false,
      firstTokenMs: null,
      counted: false,
      calls: 0,
      localNano: 0,
      spentNano: 0,
      attempts: [],
      failures: [],
    };

    let answer: Answer | undefined;
    let failure: unknown;
    try {
      Object.assign(run, await this.router.route(req));
      const similar = cacheOptions.similar ? this.similar.for(app, req) : undefined;
      answer = await this.cachedOrNew(run, this.cache.keyFor(app, req, cacheOptions, !!similar), similar);
      const by = answeredBy(run, answer.model.name);
      if (!run.sink) return { by, response: answer.response };
      if (!answer.sent) await this.sendWhole(run, by, answer.response);
      return { by };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      clearTimeout(deadlineTimer);
      this.record(run, createdAt, failure === undefined ? answer : undefined, failure);
    }
  }

  /** Saves a request that was refused before it could be read. */
  recordInvalid(app: AppEntity, requestId: string, body: unknown): void {
    void this.usage.record(
      {
        ...EMPTY_LOG,
        id: requestId,
        appId: app.id,
        promptHash: hash(body),
        routeReason: 'not routed',
        status: 'error',
        errorType: 'invalid_request',
        createdAt: new Date(),
      },
      [],
    );
    this.metrics.request({ app: app.name, status: 'refused', cache: 'skip', seconds: 0, costUsd: 0, calls: [] });
  }

  /** Uses a saved answer if there is one. Of several identical requests at once, only one asks a model. */
  private async cachedOrNew(run: Run, cacheKey: string | undefined, similar?: Similar): Promise<Answer> {
    if (!cacheKey) return this.tryModels(run);

    // A saved answer is free, but the request still counts towards the request limit.
    const admission = await this.limits.reserve(run.app, `${run.requestId}:cache`, NOTHING, true);
    await this.limits.settle(admission, NOTHING);
    run.counted = true;

    let flight: Flight | undefined;
    try {
      const found = await this.cache.find(cacheKey, run.requestId, run.signal);
      if (found.saved) return this.useSaved(run, found.saved);
      flight = found.flight;
      if (flight) run.cache = 'miss';
      const lookup = flight && similar && (await orAbort(this.similar.find(similar), run.signal));
      if (lookup?.found && (await this.sameQuestion(run, lookup.found.question, similar!.question))) {
        // Not remembered as a question of its own, or answers could drift further away with every match.
        const saved = { ...lookup.found.saved, similar: true };
        await flight!.store(saved);
        return this.useSaved(run, saved);
      }
      const answer = await this.tryModels(run);
      await flight?.store({ modelId: answer.model.id, tier: answer.model.tier, response: answer.response });
      await lookup?.remember(cacheKey);
      return answer;
    } finally {
      await flight?.end();
    }
  }

  private useSaved(run: Run, { modelId, tier, response, similar }: SavedAnswer): Answer {
    run.cache = similar ? 'similar' : 'hit';
    if (similar) run.reason = 'similar question';
    return { model: { id: modelId, name: response.model, tier }, response, sent: false };
  }

  /**
   * Asks the small model if an earlier answer fits this question too. It is a normal call: it takes a slot and is paid
   * for by the app. If it fails for any reason, the question is answered as usual.
   */
  private async sameQuestion(run: Run, earlier: string, question: string): Promise<boolean> {
    const checker = await this.router.checker();
    if (!checker) return false;
    run.checker = checker;
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(new GatewayError(499, 'cancelled', 'Too slow')), SIMILAR_CHECK_MS);
    const check: Run = {
      ...run,
      check: undefined,
      minFirstLogprob: undefined,
      sink: undefined,
      signal: AbortSignal.any([run.signal, late.signal]),
    };
    try {
      const outcome = await this.callModel(check, checker, this.similar.checkRequest(earlier, question));
      return outcome !== 'unsure' && this.similar.isSame(outcome.response);
    } catch {
      run.signal.throwIfAborted();
      return false;
    } finally {
      clearTimeout(timer);
      // The attempts are in a list that both share.
      Object.assign(run, { calls: check.calls, spentNano: check.spentNano, localNano: check.localNano });
    }
  }

  private record(run: Run, createdAt: Date, answer: Answer | undefined, failure: unknown): void {
    const { app, attempts, failures } = run;
    const hit = run.cache === 'hit' || run.cache === 'similar';
    const usage = hit ? undefined : answer?.response.usage;
    const latencyMs = msSince(run.startedAt);
    const saved = this.usage.record(
      {
        id: run.requestId,
        appId: app.id,
        promptHash: hash(run.req.messages),
        tier: (answer?.model ?? run.models[0])?.tier ?? null,
        routeReason: fullReason(run),
        finalModelId: answer?.model.id ?? null,
        cacheHit: hit,
        status: answer ? 'success' : 'error',
        errorType: answer ? null : errorTypeOf(failure),
        inputTokens: usage?.prompt_tokens ?? 0,
        outputTokens: usage?.completion_tokens ?? 0,
        estimatedCost: nanoToUsd(run.spentNano),
        latencyMs,
        firstTokenMs: run.firstTokenMs,
        createdAt,
      },
      attempts,
    );
    if (run.localNano > 0) {
      void saved.then((ok) => ok && this.localLimits.saved(app.id, run.localNano));
    }

    const nameOf = (id: string) => [...run.models, run.checker].find((model) => model?.id === id)!.name;
    this.metrics.request({
      app: app.name,
      model: answer?.model.name,
      status: answer ? 'success' : statusOf(failure),
      cache: run.cache,
      seconds: latencyMs / 1000,
      firstTokenSeconds: run.firstTokenMs === null ? undefined : run.firstTokenMs / 1000,
      costUsd: run.spentNano / 1e9,
      calls: attempts.map((attempt) => ({
        model: nameOf(attempt.modelId),
        result: attempt.errorType ?? attempt.status,
        inputTokens: attempt.inputTokens,
        outputTokens: attempt.outputTokens,
      })),
      fallback: answer && failures.length > 0 ? { from: failures[0].model, reason: failures[0].reason } : undefined,
    });
  }

  /** Tries each model in order until one gives a valid answer. Each gets at most one retry and one repair. */
  private async tryModels(run: Run): Promise<Answer> {
    let lastError: unknown;
    let retryAfter = Infinity;
    let waiting = [...run.models];
    nextModel: for (let model = waiting.shift(); model; model = waiting.shift()) {
      let req = run.req;
      let retries = 0;
      run.lastServerId = undefined;
      for (;;) {
        try {
          const outcome = await this.callModel(run, model, req);
          if (outcome === 'unsure') {
            // The large models take over. If they all fail, an unsure answer is still better than none.
            const isLarge = (other: ModelEntity) => other.tier === 'large';
            waiting = [...waiting.filter(isLarge), model, ...waiting.filter((other) => !isLarge(other))];
            continue nextModel;
          }
          const { response, sent } = outcome;
          const problem = run.check?.(response);
          if (!problem) return { model, response, sent };

          Object.assign(run.attempts.at(-1)!, { status: 'error', errorType: 'invalid_format' });
          const cutOff = wasCutOff(response);
          const detail = cutOff ? 'it reached max_tokens first. Raise it, or turn off thinking' : problem;
          lastError = new ProviderError('invalid_format', `${model.name} did not return the requested JSON: ${detail}`);
          if (req !== run.req || cutOff) break;
          req = repairRequest(run.req, response, problem);
        } catch (error) {
          // A repair is longer than the request, so it can be too large although the request was not.
          if (req !== run.req && errorTypeOf(error) === 'request_too_large') break;
          if (run.streaming || !shouldTryNextModel(error)) throw error;
          run.signal.throwIfAborted();
          lastError = error;
          const wait = retryDelay(error, retries++, model.baseUrls.length);
          if (wait === undefined || wait >= this.msLeft(run)) break;
          await pause(wait, run.signal);
        }
      }
      run.minFirstLogprob = undefined; // It fits only the first model.
      const wait = lastError instanceof GatewayError ? lastError.retryAfterSeconds : undefined;
      retryAfter = Math.min(retryAfter, wait ?? 1);
      run.failures.push({ model: model.name, reason: errorTypeOf(lastError) });
    }
    // With a single model, its own error says more than "all models failed".
    if (run.models.length === 1) throw lastError;
    throw new GatewayError(503, 'all_models_failed', 'No model could answer this request right now', retryAfter);
  }

  /** One call to one server: reserve, take a slot, call, then give back the slot and the unused reservation. */
  private async callModel(run: Run, model: ModelEntity, req: ChatRequest): Promise<CallOutcome> {
    // Paused servers are left out before the queue, so nobody waits for one that is known to be failing.
    const server = await this.balancer.pick(model, run.lastServerId);
    run.lastServerId = server.id;
    const callId = `${run.requestId}:${run.calls}`;
    const max = maxCostOf(model, req);
    const reservation = await this.limits.reserve(run.app, callId, max, !run.counted);
    run.counted = true;
    run.calls++;

    let used = NOTHING;
    try {
      const release = await this.admission.acquire(server, callId, this.msLeft(run), run.signal);
      try {
        // Checked again, because the server may have failed while this request waited.
        await this.breaker.check(server, callId);
        const attempt = this.startAttempt(run, model, server.url);
        const attemptStartedAt = performance.now();
        try {
          const outcome = await this.send(run, model, server.url, req);
          if (outcome === 'unsure') {
            attempt.status = 'unsure';
            used = maxCostOf(model, { ...req, max_tokens: 1 });
            await this.breaker.report(server, callId, 'success');
            return outcome;
          }
          const { usage } = outcome.response;
          attempt.status = 'success';
          attempt.inputTokens = usage?.prompt_tokens ?? 0;
          attempt.outputTokens = usage?.completion_tokens ?? 0;
          used = usage ? costOf(model, usage.prompt_tokens, usage.completion_tokens) : max;
          await this.breaker.report(server, callId, 'success');
          return outcome;
        } catch (error) {
          attempt.errorType = errorTypeOf(error);
          if (run.streaming || !FREE.has(attempt.errorType)) used = max;
          await this.breaker.report(server, callId, breakerResult(error));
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

  private async send(run: Run, model: ModelEntity, url: string, req: ChatRequest): Promise<CallOutcome> {
    const provider = this.providers.create(model, url);
    const tooSlow = new AbortController();
    // A model that got less than its normal time because of the deadline is not at fault: the deadline fires first.
    const timer = setTimeout(
      () => tooSlow.abort(new ProviderError('timeout', `${model.name} did not answer in time`)),
      this.config.providerTimeoutMs,
    );
    const signal = AbortSignal.any([run.signal, tooSlow.signal]);
    try {
      // JSON must be checked as a whole before any of it is sent, so it is never streamed from the model.
      const checkFirst = run.minFirstLogprob !== undefined;
      if (!checkFirst && (!run.sink || run.check)) return { response: await provider.chat(req, signal), sent: false };

      const chunks: ChatChunk[] = [];
      let written = 0;
      // A reply that is not streamed to the app is also read as a stream here, so it can be stopped after one word.
      for await (const chunk of provider.stream(checkFirst ? { ...req, logprobs: true } : req, signal)) {
        const logprob = checkFirst ? takeLogprob(chunk) : undefined;
        chunks.push(chunk);
        if (run.minFirstLogprob !== undefined && (logprob !== undefined || hasOutput(chunk))) {
          // Leaving the loop also cancels the call.
          if (!this.sureEnough(run, logprob)) return 'unsure';
        }
        if (!run.sink) continue;
        // Until there is real output, nothing is sent and another model can still take over.
        if (!run.streaming && !hasOutput(chunk)) continue;
        if (!run.streaming) {
          clearTimeout(timer);
          this.startStream(run, answeredBy(run, model.name));
        }
        for (; written < chunks.length; written++) await run.sink.write(chunks[written], run.signal);
      }
      return { response: joinChunks(chunks), sent: run.sink !== undefined };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Checks the first word, once per request. A model that gives no score keeps the request. */
  private sureEnough(run: Run, logprob: number | undefined): boolean {
    const sure = logprob === undefined || logprob >= run.minFirstLogprob!;
    const percent = logprob === undefined ? 'without a score' : `${(100 * Math.exp(logprob)).toFixed(1)}% sure`;
    run.reason = `first word ${percent}${sure ? '' : ', so large model'}`;
    run.minFirstLogprob = undefined;
    return sure;
  }

  private startStream(run: Run, by: AnsweredBy): void {
    run.streaming = true;
    run.firstTokenMs = msSince(run.startedAt);
    run.sink!.start(by);
  }

  /** Streams an answer that is already complete, because it was saved or had to be checked first. */
  private async sendWhole(run: Run, by: AnsweredBy, response: ChatResponse): Promise<void> {
    this.startStream(run, by);
    for (const chunk of splitIntoChunks(response)) await run.sink!.write(chunk, run.signal);
  }

  private startAttempt(run: Run, model: ModelEntity, server: string): AttemptLog {
    const attempt: AttemptLog = {
      modelId: model.id,
      server,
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
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex');

/** Such as "score=2: reasoning; fake-b failed: connection". */
const fullReason = ({ reason, failures }: Run) =>
  [reason, ...failures.map((failure) => `${failure.model} failed: ${failure.reason}`)].join('; ');

const answeredBy = (run: Run, model: string): AnsweredBy => ({
  model,
  fallback: run.failures.length > 0,
  cache: run.cache,
  reason: fullReason(run),
});

/** True once a chunk carries text, thinking or a tool call, or ends the reply. The first chunk often has only a role. */
function hasOutput(chunk: ChatChunk): boolean {
  return chunk.choices.some(
    ({ delta = {}, finish_reason }) =>
      finish_reason || Object.entries(delta).some(([name, value]) => name !== 'role' && value !== null && value !== ''),
  );
}

/** Removes the scores from a chunk, because the app did not ask for them, and returns the first one. */
function takeLogprob(chunk: ChatChunk): number | undefined {
  let first: unknown;
  for (const choice of chunk.choices) {
    first ??= (choice.logprobs as { content?: { logprob?: unknown }[] } | null | undefined)?.content?.[0]?.logprob;
    delete choice.logprobs;
  }
  return typeof first === 'number' ? first : undefined;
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
  if (error instanceof HttpException && error.getStatus() < 500) return 'invalid_request';
  return 'internal';
}

function statusOf(error: unknown): RequestMetrics['status'] {
  if (errorTypeOf(error) === 'cancelled') return 'cancelled';
  const refused = error instanceof HttpException && error.getStatus() < 500;
  return refused || (error instanceof ProviderError && error.type === 'bad_request') ? 'refused' : 'error';
}
