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
}

/** Picks the models for a request, and says why. */
@Injectable()
export class RouterService {
  constructor(
    private readonly settings: SettingsService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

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
