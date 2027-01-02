import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Counter, Gauge, Histogram, Registry } from 'prom-client';
import { AdmissionService } from '../admission/admission.service.js';
import { serversOf } from '../balancing/balancer.service.js';
import { CONFIG, type Config } from '../config.js';
import { BreakerService } from '../reliability/breaker.service.js';
import { SettingsService } from '../settings/settings.service.js';

/** Up to the 60-second deadline. The library's own buckets stop at 10 seconds. */
const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 45, 60, 90];
const BREAKER_VALUE: Record<string, number> = { closed: 0, half_open: 0.5, open: 1 };

export interface RequestMetrics {
  app: string;
  /** The model that answered. */
  model?: string;
  status: 'success' | 'error' | 'refused' | 'cancelled';
  cache: 'hit' | 'similar' | 'miss' | 'skip';
  seconds: number;
  firstTokenSeconds?: number;
  costUsd: number;
  calls: { model: string; result: string; inputTokens: number; outputTokens: number }[];
  /** Set if the first choice did not answer. */
  fallback?: { from: string; reason: string };
}

/**
 * Prometheus metrics, on their own local port so that exposing the API never exposes them.
 * Labels hold only names from the database, never a request ID or text from a request.
 */
@Injectable()
export class MetricsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MetricsService.name);
  private readonly registry = new Registry();
  private readonly server = createServer((req, res) => {
    if (req.url !== '/metrics') return void res.writeHead(404).end();
    this.read().then(
      (text) => res.writeHead(200, { 'content-type': this.registry.contentType }).end(text),
      (error: Error) => {
        this.logger.error(error.message);
        res.writeHead(500).end();
      },
    );
  });

  private readonly duration = this.histogram('gateway_request_duration_seconds', 'Time per request', ['model', 'status']);
  private readonly firstToken = this.histogram('gateway_first_token_seconds', 'Time to the first streamed token', ['model']);
  private readonly tokens = this.counter('gateway_tokens_total', 'Tokens used', ['model', 'direction']);
  private readonly cost = this.counter('gateway_estimated_cost_total', 'Estimated cost in USD', ['app']);
  private readonly cache = this.counter('gateway_cache_total', 'Cache lookups', ['result']);
  private readonly fallbacks = this.counter('gateway_fallback_total', 'Answers from another model', ['from', 'to', 'reason']);
  private readonly calls = this.counter('gateway_model_calls_total', 'Calls to models', ['model', 'result']);
  private readonly refusedKeys = this.counter('gateway_refused_keys_total', 'Requests with a missing or wrong key', []);
  private readonly breakerState = this.gauge('gateway_breaker_state', '0 closed, 0.5 testing, 1 open');
  private readonly queueDepth = this.gauge('gateway_queue_depth', 'Requests waiting for a slot');
  private readonly activeSlots = this.gauge('gateway_active_slots', 'Slots in use');

  constructor(
    private readonly settings: SettingsService,
    private readonly breaker: BreakerService,
    private readonly admission: AdmissionService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async onModuleInit(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject).listen(this.config.metricsPort, this.config.listenHost, resolve);
    });
    this.logger.log(`Metrics on http://${this.config.listenHost}:${(this.server.address() as AddressInfo).port}/metrics`);
  }

  onModuleDestroy(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  request(r: RequestMetrics): void {
    // Hits get their own line. Counted as the model, they would make it look much faster than it is.
    const model = r.cache === 'hit' || r.cache === 'similar' ? 'cache' : (r.model ?? 'none');
    this.duration.observe({ model, status: r.status }, r.seconds);
    if (r.firstTokenSeconds !== undefined) this.firstToken.observe({ model }, r.firstTokenSeconds);
    this.cost.inc({ app: r.app }, r.costUsd);
    if (r.cache !== 'skip') this.cache.inc({ result: r.cache });
    if (r.fallback && r.model) this.fallbacks.inc({ ...r.fallback, to: r.model });
    for (const call of r.calls) {
      this.calls.inc({ model: call.model, result: call.result });
      this.tokens.inc({ model: call.model, direction: 'input' }, call.inputTokens);
      this.tokens.inc({ model: call.model, direction: 'output' }, call.outputTokens);
    }
  }

  refusedKey(): void {
    this.refusedKeys.inc();
  }

  /** Breakers and queues live in Redis, so they are read when Prometheus asks. */
  async read(): Promise<string> {
    const models = await this.settings.enabledModels().catch(() => []);
    for (const gauge of [this.breakerState, this.queueDepth, this.activeSlots]) gauge.reset();
    await Promise.all(
      models.flatMap(serversOf).map(async (server) => {
        const [state, load] = await Promise.all([this.breaker.state(server), this.admission.load(server)]);
        const labels = { model: server.name, server: server.url };
        this.breakerState.set(labels, BREAKER_VALUE[state]);
        this.queueDepth.set(labels, load.waiting);
        this.activeSlots.set(labels, load.active);
      }),
    );
    return this.registry.metrics();
  }

  private counter(name: string, help: string, labelNames: string[]) {
    return new Counter({ name, help, labelNames, registers: [this.registry] });
  }

  private gauge(name: string, help: string) {
    return new Gauge({ name, help, labelNames: ['model', 'server'], registers: [this.registry] });
  }

  private histogram(name: string, help: string, labelNames: string[]) {
    return new Histogram({ name, help, labelNames, buckets: SECONDS, registers: [this.registry] });
  }
}
