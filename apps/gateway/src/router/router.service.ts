import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';
import type { ModelEntity } from '../db/entities.js';
import type { ChatRequest } from '../providers/provider.js';
import { SettingsService } from '../settings/settings.service.js';
import { estimateTokens, HARD_SCORE, scoreRequest } from './score.js';

export interface Route {
  /** Tried in order. */
  models: ModelEntity[];
  reason: string;
  /** Set if the first model must be this sure of its first word. Otherwise the large models go first. */
  minFirstLogprob?: number;
}

/** Picks the models for a request, and says why. */
@Injectable()
export class RouterService {
  constructor(
    private readonly settings: SettingsService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** The model that decides if two questions are the same, if it can be used. */
  async checker(): Promise<ModelEntity | undefined> {
    return (await this.settings.enabledModels()).find((model) => model.name === this.config.defaultModel);
  }

  /** An app that names a model gets that model or an error, never a different model. */
  async route(req: ChatRequest): Promise<Route> {
    const enabled = await this.settings.enabledModels();
    const find = (name: string) => enabled.find((model) => model.name === name);
    if (req.model !== 'auto') {
      const model = find(req.model);
      if (!model) throw new NotFoundException(`Model "${req.model}" does not exist or is turned off`);
      return { models: [model], reason: 'named by app' };
    }

    const names = [...new Set([this.config.defaultModel, ...this.config.fallbackModels])];
    const models = names.map(find).filter((model) => model !== undefined);
    if (models.length === 0) throw new NotFoundException('No model for "auto" exists and is turned on');
    const able = models.filter((model) => canHandle(model, req));
    if (able.length === 0) throw new BadRequestException('No model for "auto" supports this request\'s tools or length');

    const small = able.find((model) => model.tier === 'small');
    if (small?.minFirstLogprob != null && able.some((model) => model.tier === 'large') && canCheckFirstWord(req)) {
      const others = able.filter((model) => model !== small);
      const models = [small, ...others.filter((model) => model.tier === 'small'), ...others.filter((model) => model.tier !== 'small')];
      return { models, reason: 'first word not checked', minFirstLogprob: small.minFirstLogprob };
    }

    // Models of the right size first. Within a size, and after it, the configured order stays.
    const { score, reason } = scoreRequest(req);
    const tier = score >= HARD_SCORE ? 'large' : 'small';
    const ordered = [...able.filter((model) => model.tier === tier), ...able.filter((model) => model.tier !== tier)];
    return { models: ordered, reason };
  }
}

/** The model itself makes the final decision on length. */
function canHandle(model: ModelEntity, req: ChatRequest): boolean {
  if (Array.isArray(req.tools) && req.tools.length > 0 && !model.supportsTools) return false;
  return estimateTokens(req.messages) + req.max_tokens <= model.contextLimit;
}

/**
 * Only for the kind of request the check was tested on: plain text, with thinking off. JSON and tool calls often start
 * with the same symbol, and a thinking model does not start with its answer.
 */
function canCheckFirstWord(req: ChatRequest): boolean {
  if (req.reasoning_effort !== 'none' || req.response_format || req.logprobs) return false;
  if (Array.isArray(req.tools) && req.tools.length > 0) return false;
  return req.messages.every(
    ({ content }) => typeof content === 'string' || (Array.isArray(content) && content.every((part) => part?.type === 'text')),
  );
}
