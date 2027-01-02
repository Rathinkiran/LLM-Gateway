import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { request } from 'undici';
import { CONFIG, type Config } from '../config.js';
import type { AppEntity } from '../db/entities.js';
import type { ChatRequest, ChatResponse } from '../providers/provider.js';
import { RedisService } from '../redis.js';
import { CoolOff } from '../timing.js';
import { sortKeys, type SavedAnswer } from './cache.service.js';
import { LIST, REMEMBER } from './scripts.js';

/**
 * These four belong together: results/similar-questions-hidden.json was measured with exactly these. The embedding
 * alone is not enough, because "from Paris to Rome" and "from Rome to Paris" are almost the same to it.
 */
const PREFIX = 'clustering: ';
const MIN_ALIKE = 0.9;
const sameAnswerPrompt = (a: string, b: string) =>
  `Question A: ${a}\nQuestion B: ${b}\n\nWould one single answer be a correct and complete answer to both questions? ` +
  'Names, numbers, places, direction and time must all match. Answer only Yes or No.';
const saysYes = (text: unknown) => typeof text === 'string' && text.trim().toLowerCase() === 'yes';

/** The check was tested on short questions. */
const MAX_QUESTION_LENGTH = 300;
const MAX_KEPT = 100;
const KEEP_SECONDS = 3600;
const EMBED_TIMEOUT_MS = 1000;

/** A request whose answer may come from a similar question. */
export interface Similar {
  /** Only questions with the same app, model, system prompt and settings are compared. */
  group: string;
  question: string;
}

interface Kept {
  question: string;
  vector: string;
  /** Where the exact cache has its answer. */
  key: string;
}

export interface Lookup {
  /** The most similar question that still has a saved answer. */
  found?: { question: string; alike: number; saved: SavedAnswer };
  /** Lets later questions find this one. */
  remember(key: string): Promise<void>;
}

/** Finds earlier questions that look like a new one. Whether they really ask the same is for a model to decide. */
@Injectable()
export class SimilarService {
  private readonly logger = new Logger(SimilarService.name);
  private readonly coolOff = new CoolOff(10_000);

  constructor(
    private readonly redis: RedisService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Undefined unless this is the kind of request the check was tested on: one short question, in plain text. */
  for(app: AppEntity, req: ChatRequest): Similar | undefined {
    if (!this.config.embeddingUrl || req.response_format || req.logprobs || req.tools) return undefined;
    const question = req.messages.at(-1)!;
    const before = req.messages.slice(0, -1);
    if (question.role !== 'user' || typeof question.content !== 'string' || !question.content.trim()) return undefined;
    if (question.content.length > MAX_QUESTION_LENGTH || before.some(({ role }) => role !== 'system')) return undefined;
    const rest = { ...req, messages: [...before, { ...question, content: '' }] };
    const group = createHash('sha256').update(JSON.stringify([app.id, sortKeys(rest)])).digest('hex');
    return { group, question: question.content };
  }

  /** Returns nothing if the embedding model or Redis does not answer: the request then goes to a model as usual. */
  async find({ group, question }: Similar): Promise<Lookup | undefined> {
    const list = `cache:similar:{${group}}`;
    try {
      const vector = await this.coolOff.run(() => this.embed(question));
      const kept = ((await this.redis.run(LIST, [list], [])) as string[]).map((text) => JSON.parse(text) as Kept);
      const best = kept
        .map((entry) => ({ ...entry, alike: cosine(vector, decode(entry.vector)) }))
        .filter(({ alike }) => alike >= MIN_ALIKE)
        .sort((a, b) => b.alike - a.alike)[0];
      const saved = best && ((await this.redis.run(`return redis.call('GET', KEYS[1])`, [`cache:{${best.key}}`], [])) as string | null);
      return {
        found: saved ? { question: best.question, alike: best.alike, saved: JSON.parse(saved) as SavedAnswer } : undefined,
        remember: async (key) => {
          const entry: Kept = { question, vector: encode(vector), key };
          await this.redis.run(REMEMBER, [list], [JSON.stringify(entry), MAX_KEPT, KEEP_SECONDS]).catch(() => {});
        },
      };
    } catch (error) {
      this.logger.warn(`Skipping similar questions: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** Asks a model for one word: would the same answer fit both questions? */
  checkRequest(earlier: string, question: string): ChatRequest {
    return {
      model: 'auto',
      messages: [{ role: 'user', content: sameAnswerPrompt(earlier, question) }],
      max_tokens: 1,
      temperature: 0,
      reasoning_effort: 'none',
    };
  }

  isSame(response: ChatResponse): boolean {
    return saysYes((response.choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content);
  }

  private async embed(text: string): Promise<Float32Array> {
    const res = await request(`${this.config.embeddingUrl}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.config.embeddingModel, input: PREFIX + text }),
      signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
    });
    const body = (await res.body.json()) as { data?: { embedding?: number[] }[] };
    const vector = body.data?.[0]?.embedding;
    if (res.statusCode !== 200 || !vector?.length) throw new Error(`The embedding model returned ${res.statusCode}`);
    return Float32Array.from(vector);
  }
}

const encode = (vector: Float32Array) => Buffer.from(vector.buffer).toString('base64');
const decode = (text: string) => new Float32Array(new Uint8Array(Buffer.from(text, 'base64')).buffer);

/** 1 means the same direction. Vectors of different lengths come from different models, so they never match. */
function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let [dot, aa, bb] = [0, 0, 0];
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return dot / Math.sqrt(aa * bb) || 0;
}
