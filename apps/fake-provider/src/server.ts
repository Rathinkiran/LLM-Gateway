import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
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
  /** Drops every connection, like a crashed server. */
  down: boolean;
}

const HEALTHY: Behaviour = {
  delayMs: 0,
  rate429: 0,
  retryAfterSeconds: 1,
  rate500: 0,
  rateTimeout: 0,
  rateBrokenJson: 0,
  down: false,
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
      down: { type: 'boolean' },
    },
  },
};

interface ChatBody {
  model?: string;
  messages?: { content?: unknown }[];
  response_format?: { type?: string };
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

  app.get('/control', async () => ({ name, calls, behaviour }));

  app.post<{ Body: Partial<Behaviour> }>('/control', { schema: controlSchema }, async (req, reply) => {
    const next = { ...behaviour, ...req.body };
    if (next.rate429 + next.rate500 + next.rateTimeout + next.rateBrokenJson > 1) {
      return reply.code(400).send({ error: 'failure rates add up to more than 1' });
    }
    behaviour = next;
    return { name, calls, behaviour };
  });

  app.post('/control/reset', async () => {
    behaviour = { ...HEALTHY };
    calls = 0;
    return { name, calls, behaviour };
  });

  app.post<{ Body: ChatBody }>('/v1/chat/completions', async (req, reply) => {
    calls++;
    if (behaviour.down) {
      reply.hijack();
      req.raw.socket.destroy();
      return;
    }

    const outcome = pickOutcome(behaviour);
    const { delayMs, retryAfterSeconds } = behaviour;
    if (outcome === 'timeout') {
      reply.hijack();
      return;
    }
    if (delayMs > 0) await sleep(delayMs);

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

    const promptTokens = countTokens(JSON.stringify(req.body.messages ?? []));
    const completionTokens = countTokens(content);
    return {
      id: `chatcmpl-${randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: req.body.model ?? name,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  });

  return app;
}
