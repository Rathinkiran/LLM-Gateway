import type { DataSourceOptions } from 'typeorm';
import { ApiKeyEntity, AppEntity, AttemptEntity, ModelEntity, RequestEntity } from './entities.js';
import { Initial1798700000000 } from './migrations/1798700000000-initial.js';
import { AppsAndKeys1798800000000 } from './migrations/1798800000000-apps-and-keys.js';

export function databaseOptions(url: string): DataSourceOptions {
  return {
    type: 'postgres',
    url,
    entities: [AppEntity, ApiKeyEntity, ModelEntity, RequestEntity, AttemptEntity],
    migrations: [Initial1798700000000, AppsAndKeys1798800000000],
    synchronize: false,
  };
}
