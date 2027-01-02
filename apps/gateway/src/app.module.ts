import { Module, type DynamicModule } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminController } from './admin/admin.controller.js';
import { AdmissionService } from './admission/admission.service.js';
import { BalancerService } from './balancing/balancer.service.js';
import { CacheService } from './cache/cache.service.js';
import { SimilarService } from './cache/similar.service.js';
import { ChatController } from './chat/chat.controller.js';
import { ChatService } from './chat/chat.service.js';
import { ModelsController } from './chat/models.controller.js';
import { CONFIG, type Config } from './config.js';
import { databaseOptions } from './db/options.js';
import { HealthController } from './health.controller.js';
import { LimitsService } from './limits/limits.service.js';
import { LocalLimits } from './limits/local-limits.js';
import { MetricsService } from './metrics/metrics.service.js';
import { ProviderFactory } from './providers/provider.factory.js';
import { RedisService } from './redis.js';
import { BreakerService } from './reliability/breaker.service.js';
import { RouterService } from './router/router.service.js';
import { SettingsService } from './settings/settings.service.js';
import { UsageService } from './usage/usage.service.js';

@Module({})
export class AppModule {
  static register(config: Config): DynamicModule {
    return {
      module: AppModule,
      imports: [TypeOrmModule.forRoot(databaseOptions(config.databaseUrl))],
      controllers: [ChatController, ModelsController, AdminController, HealthController],
      providers: [
        { provide: CONFIG, useValue: config },
        RedisService,
        ChatService,
        SettingsService,
        RouterService,
        LocalLimits,
        LimitsService,
        AdmissionService,
        BreakerService,
        BalancerService,
        CacheService,
        SimilarService,
        MetricsService,
        ProviderFactory,
        UsageService,
      ],
    };
  }
}
