import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiKeyGuard } from '../auth/api-key.guard.js';
import { SettingsService } from '../settings/settings.service.js';

/** The models an app can name, in the OpenAI shape. */
@Controller('v1/models')
@UseGuards(ApiKeyGuard)
export class ModelsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  async list() {
    const names = (await this.settings.enabledModels()).map((model) => model.name).sort();
    return { object: 'list', data: ['auto', ...names].map((id) => ({ id, object: 'model', created: 0, owned_by: 'gateway' })) };
  }
}
