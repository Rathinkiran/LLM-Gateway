import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { CONFIG, type Config } from '../config.js';
import type { ModelEntity } from '../db/entities.js';
import type { ChatRequest } from '../providers/provider.js';
import { SettingsService } from '../settings/settings.service.js';

export interface Route {
  /** Tried in order. */
  models: ModelEntity[];
  reason: string;
}

/** Picks the models for a request. Scoring by difficulty replaces the fixed order in week 4. */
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
    const reason = able[0].name === this.config.defaultModel ? 'auto: default model' : 'auto: default model skipped';
    return { models: able, reason };
  }
}

/** Tokens are estimated at 4 bytes each. The model itself makes the final decision on length. */
function canHandle(model: ModelEntity, req: ChatRequest): boolean {
  if (Array.isArray(req.tools) && req.tools.length > 0 && !model.supportsTools) return false;
  const promptTokens = Buffer.byteLength(JSON.stringify(req.messages)) / 4;
  return promptTokens + req.max_tokens <= model.contextLimit;
}
