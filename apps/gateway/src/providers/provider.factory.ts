import { Injectable } from '@nestjs/common';
import type { ModelEntity } from '../db/entities.js';
import { OpenAiStyleProvider } from './openai-style.provider.js';
import type { ModelProvider } from './provider.js';

/** Maps the models.provider column to code. A provider with its own API gets a new class and a line here. */
const PROVIDERS: Record<string, new (model: ModelEntity, url: string) => ModelProvider> = {
  ollama: OpenAiStyleProvider,
  fake: OpenAiStyleProvider,
};

@Injectable()
export class ProviderFactory {
  create(model: ModelEntity, url: string): ModelProvider {
    const Provider = PROVIDERS[model.provider];
    if (!Provider) throw new Error(`Model ${model.name} has unknown provider "${model.provider}"`);
    return new Provider(model, url);
  }
}
