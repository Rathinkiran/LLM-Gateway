import { Body, Controller, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { once } from 'node:events';
import { ApiKeyGuard, type AppRequest } from '../auth/api-key.guard.js';
import type { CacheOptions } from '../cache/cache.service.js';
import { CONFIG, type Config } from '../config.js';
import { GatewayError } from '../gateway-error.js';
import { toOpenAiError } from '../openai-error.filter.js';
import { ChatService, type AnsweredBy, type StreamSink } from './chat.service.js';
import { parseChatRequest } from './parse-chat-request.js';

@Controller('v1/chat/completions')
@UseGuards(ApiKeyGuard)
export class ChatController {
  constructor(
    private readonly chat: ChatService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Post()
  async create(@Body() body: unknown, @Req() req: AppRequest, @Res() reply: FastifyReply): Promise<void> {
    const parsed = this.parse(req, body);
    const gone = new AbortController();
    // "close" also follows a complete reply, so only an unfinished one means the app has left.
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) gone.abort(left());
    });
    // The app may have left while its key was checked, before this listener existed.
    if (reply.raw.destroyed) gone.abort(left());

    if (!parsed.stream) {
      const { by, response } = await this.chat.answer(req.gatewayApp, req.id, parsed, cacheOptions(req), gone.signal);
      void reply.code(200).headers(headersFor(by)).send(response);
      return;
    }

    const sink = new SseSink(reply);
    try {
      await this.chat.answer(req.gatewayApp, req.id, parsed, cacheOptions(req), gone.signal, sink);
      sink.end();
    } catch (error) {
      // Before the first token nothing is sent, so the error filter can still send a normal error.
      if (!sink.started) throw error;
      sink.fail(error);
    }
  }

  private parse(req: AppRequest, body: unknown) {
    try {
      return parseChatRequest(body, this.config.defaultMaxTokens);
    } catch (error) {
      this.chat.recordInvalid(req.gatewayApp, req.id, body);
      throw error;
    }
  }
}

const left = () => new GatewayError(499, 'cancelled', 'The app disconnected');

const headersFor = (by: AnsweredBy) => ({
  'x-gateway-model': by.model,
  'x-gateway-fallback': String(by.fallback),
  'x-gateway-cache': by.cache,
  'x-gateway-reason': by.reason,
});

const cacheOptions = ({ headers }: AppRequest): CacheOptions => ({
  wanted: headers['x-gateway-cache'] === 'true' || headers['x-gateway-cache'] === 'similar',
  similar: headers['x-gateway-cache'] === 'similar',
  noStore: /\bno-store\b/i.test(headers['cache-control'] ?? ''),
});

/** Writes a reply as server-sent events. */
class SseSink implements StreamSink {
  started = false;

  constructor(private readonly reply: FastifyReply) {}

  start(by: AnsweredBy): void {
    this.started = true;
    this.reply.hijack();
    this.reply.raw.writeHead(200, {
      ...(this.reply.getHeaders() as Record<string, string>),
      ...headersFor(by),
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
  }

  /**
   * Waits while the app is slower than the model, so a long answer does not pile up in memory.
   * The signal ends the wait, so an app that stops reading cannot hold a slot forever.
   */
  async write(data: unknown, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.reply.raw.write(`data: ${JSON.stringify(data)}\n\n`)) return;
    await once(this.reply.raw, 'drain', { signal }).catch((error: unknown) => {
      signal.throwIfAborted();
      throw error;
    });
  }

  end(): void {
    this.reply.raw.end('data: [DONE]\n\n');
  }

  /** Ends with an error and no [DONE], so the app cannot mistake half an answer for a whole one. */
  fail(error: unknown): void {
    if (this.reply.raw.destroyed) return;
    // An app that has stopped reading would never receive the error either.
    if (this.reply.raw.writableNeedDrain) this.reply.raw.destroy();
    else this.reply.raw.end(`data: ${JSON.stringify(toOpenAiError(error).body)}\n\n`);
  }
}
