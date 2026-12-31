import { Module, type DynamicModule } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminController } from './admin/admin.controller.js';
import { AdmissionService } from './admission/admission.service.js';
import { ChatController } from './chat/chat.controller.js';
import { ChatService } from './chat/chat.service.js';
import { CONFIG, type Config } from './config.js';
import { databaseOptions } from './db/options.js';
import { HealthController } from './health.controller.js';
import { LimitsService } from './limits/limits.service.js';
import { ProviderFactory } from './providers/provider.factory.js';
import { RedisService } from './redis.js';
import { UsageService } from './usage/usage.service.js';

@Module({})
export class AppModule {
  static register(config: Config): DynamicModule {
    return {
      module: AppModule,
      imports: [TypeOrmModule.forRoot(databaseOptions(config.databaseUrl))],
      controllers: [ChatController, AdminController, HealthController],
      providers: [
        { provide: CONFIG, useValue: config },
        RedisService,
        ChatService,
        LimitsService,
        AdmissionService,
        ProviderFactory,
        UsageService,
      ],
    };
  }
}
