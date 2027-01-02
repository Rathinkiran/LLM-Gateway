import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

/** What the fake model should do. Rates are 0 to 1, and the failure rates must not add up to more than 1. */
export interface Behaviour {
  delayMs: number;
  rate429: number;
  retryAfterSeconds: number;
  rate500: number;
  /** Accepts the request and never answers. */
  rateTimeout: number;
  /** Replies normally, but the message content is JSON cut off halfway. */
  rateBrokenJson: number;
  /** Reply length in tokens, still capped by the request's max_tokens. 0 keeps the short default reply. */
  completionTokens: number;
  /** Leaves token usage out of the reply. */
  omitUsage: boolean;
  /** Drops every connection, like a crashed server. */
  down: boolean;
  /** Answers this many calls with status 500, then goes back to the rates above. */
  failNext: number;
  /** Sends broken JSON for this many calls. */
  brokenJsonNext: number;
  /** Streaming only: pause before each word after the first. */
  chunkDelayMs: number;
  /** Streaming only: drops the connection after this many words. 0 never does. */
  dropAfterChunks: number;
  /** Streaming only: how sure the model is of its first word, if the request asks for logprobs. null leaves it out. */
  firstLogprob: number | null;
  /** What it says when only one token is asked for, such as "Yes". Empty gives the normal reply, cut off. */
  oneTokenReply: string;
}

const HEALTHY: Behaviour = {
  delayMs: 0,
  rate429: 0,
  retryAfterSeconds: 1,
  rate500: 0,
  rateTimeout: 0,
  rateBrokenJson: 0,
  completionTokens: 0,
  omitUsage: false,
  down: false,
  failNext: 0,
  brokenJsonNext: 0,
  chunkDelayMs: 0,
  dropAfterChunks: 0,
  firstLogprob: 0,
  oneTokenReply: '',
};

const rate = { type: 'number', minimum: 0, maximum: 1 };
const controlSchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      delayMs: { type: 'integer', minimum: 0 },
      rate429: rate,
      retryAfterSeconds: { type: 'integer', minimum: 0 },
      rate500: rate,
      rateTimeout: rate,
      rateBrokenJson: rate,
      completionTokens: { type: 'integer', minimum: 0 },
      omitUsage: { type: 'boolean' },
      down: { type: 'boolean' },
      failNext: { type: 'integer', minimum: 0 },
      brokenJsonNext: { type: 'integer', minimum: 0 },
      chunkDelayMs: { type: 'integer', minimum: 0 },
      dropAfterChunks: { type: 'integer', minimum: 0 },
      firstLogprob: { type: ['number', 'null'], maximum: 0 },
      oneTokenReply: { type: 'string', maxLength: 4 },
    },
  },
};

interface ChatBody {
  model?: string;
  messages?: { content?: unknown }[];
  max_tokens?: number;
  response_format?: { type?: string };
  stream?: boolean;
  logprobs?: boolean;
  stream_options?: { include_usage?: boolean };
}

type Outcome = 'ok' | '429' | '500' | 'timeout' | 'brokenJson';

function pickOutcome(b: Behaviour): Outcome {
  let roll = Math.random();
  const options: [Outcome, number][] = [
    ['429', b.rate429],
    ['500', b.rate500],
    ['timeout', b.rateTimeout],
    ['brokenJson', b.rateBrokenJson],
  ];
  for (const [outcome, chance] of options) {
    if (roll < chance) return outcome;
    roll -= chance;
  }
  return 'ok';
}

/** Rough count: about 4 characters per token. */
const countTokens = (text: string) => Math.ceil(text.length / 4);

export function buildFakeProvider(name = 'fake'): FastifyInstance {
  // additionalProperties would otherwise be silently removed, hiding typos in control requests.
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } }, forceCloseConnections: true });
  let behaviour: Behaviour = { ...HEALTHY };
  let calls = 0;
  let active = 0;
  let peakActive = 0;
  let cancelled = 0;
  const state = () => ({ name, calls, active, peakActive, cancelled, behaviour });

  app.get('/control', async () => state());

  app.post<{ Body: Partial<Behaviour> }>('/control', { schema: controlSchema }, async (req, reply) => {
    const next = { ...behaviour, ...req.body };
    if (next.rate429 + next.rate500 + next.rateTimeout + next.rateBrokenJson > 1) {
      return reply.code(400).send({ error: 'failure rates add up to more than 1' });
    }
    behaviour = next;
    return state();
  });

  app.post('/control/reset', async () => {
    behaviour = { ...HEALTHY };
    calls = 0;
    cancelled = 0;
    peakActive = active;
    return state();
  });

  app.post<{ Body: ChatBody }>('/v1/chat/completions', async (req, reply) => {
    calls++;
    if (behaviour.down) {
      reply.hijack();
      req.raw.socket.destroy();
      return;
    }

    let outcome = pickOutcome(behaviour);
    if (behaviour.failNext > 0) {
      behaviour.failNext--;
      outcome = '500';
    } else if (behaviour.brokenJsonNext > 0) {
      behaviour.brokenJsonNext--;
      outcome = 'brokenJson';
    }
    const { delayMs, retryAfterSeconds, completionTokens: wantedTokens, omitUsage } = behaviour;
    const { chunkDelayMs, dropAfterChunks, firstLogprob } = behaviour;

    // "close" comes after a finished reply too, so only an unfinished one counts as cancelled.
    const gone = new AbortController();
    active++;
    peakActive = Math.max(peakActive, active);
    reply.raw.once('close', () => {
      active--;
      if (reply.raw.writableFinished) return;
      if (!dropped) cancelled++;
      gone.abort();
    });
    let dropped = false;

    if (outcome === 'timeout') {
      reply.hijack();
      return;
    }
    if (delayMs > 0) await sleep(delayMs, undefined, { signal: gone.signal }).catch(() => {});
    if (gone.signal.aborted) {
      reply.hijack();
      return;
    }

    if (outcome === '429') {
      return reply
        .code(429)
        .header('retry-after', retryAfterSeconds)
        .send({ error: { message: 'Fake rate limit', type: 'rate_limit_error' } });
    }
    if (outcome === '500') {
      return reply.code(500).send({ error: { message: 'Fake server error', type: 'server_error' } });
    }

    const wantsJson = req.body.response_format?.type?.startsWith('json') ?? false;
    let content = `Fake answer from ${name}`;
    if (wantsJson) content = JSON.stringify({ answer: content });
    if (outcome === 'brokenJson') content = '{"answer": "cut off';
    if (wantedTokens > 0) content = 'abc '.repeat(wantedTokens);

    const maxTokens = req.body.max_tokens ?? Infinity;
    if (maxTokens === 1 && behaviour.oneTokenReply) content = behaviour.oneTokenReply;
    const cutOff = countTokens(content) > maxTokens;
    if (cutOff) content = content.slice(0, maxTokens * 4);

    const promptTokens = countTokens(JSON.stringify(req.body.messages ?? []));
    const completionTokens = countTokens(content);
    const usage = omitUsage
      ? undefined
      : {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        };
    const common = {
      id: `chatcmpl-${randomUUID()}`,
      created: Math.floor(Date.now() / 1000),
      model: req.body.model ?? name,
    };
    const finishReason = cutOff ? 'length' : 'stop';

    if (!req.body.stream) {
      return {
        ...common,
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finishReason }],
        usage,
      };
    }

    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (extra: object) =>
      reply.raw.write(`data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', ...extra })}\n\n`);
    const sendDelta = (delta: object, finish: string | null = null, extra: object = {}) =>
      send({ choices: [{ index: 0, delta, finish_reason: finish, ...extra }] });

    sendDelta({ role: 'assistant', content: '' });
    const words = content.match(/\S+\s*/g) ?? [content];
    for (const [i, word] of words.entries()) {
      if (i > 0 && chunkDelayMs > 0) {
        await sleep(chunkDelayMs, undefined, { signal: gone.signal }).catch(() => {});
      }
      if (gone.signal.aborted) return;
      if (dropAfterChunks > 0 && i === dropAfterChunks) {
        dropped = true;
        reply.raw.destroy();
        return;
      }
      // Waits for a slow reader, like a real server does.
      // Like Ollama, only the first word gets a score.
      const scored = i === 0 && req.body.logprobs && firstLogprob !== null;
      const score = scored ? { logprobs: { content: [{ token: word, logprob: firstLogprob }] } } : {};
      if (!sendDelta({ content: word }, null, score)) await once(reply.raw, 'drain', { signal: gone.signal }).catch(() => {});
    }
    sendDelta({}, finishReason);
    if (usage && req.body.stream_options?.include_usage) send({ choices: [], usage });
    reply.raw.end('data: [DONE]\n\n');
  });

  /** Counts words, so questions with mostly the same words get similar vectors. */
  app.post<{ Body: { input: string } }>('/v1/embeddings', async (req, reply) => {
    if (behaviour.down) {
      reply.hijack();
      req.raw.socket.destroy();
      return;
    }
    const embedding = new Array<number>(256).fill(0);
    for (const word of req.body.input.toLowerCase().match(/\w+/g) ?? []) {
      embedding[createHash('sha256').update(word).digest()[0]]++;
    }
    return { object: 'list', data: [{ object: 'embedding', index: 0, embedding }] };
  });

  return app;
}
