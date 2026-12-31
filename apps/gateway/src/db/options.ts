import type { DataSourceOptions } from 'typeorm';
import { AttemptEntity, ModelEntity, RequestEntity } from './entities.js';
import { Initial1798700000000 } from './migrations/1798700000000-initial.js';

export function databaseOptions(url: string): DataSourceOptions {
  return {
    type: 'postgres',
    url,
    entities: [ModelEntity, RequestEntity, AttemptEntity],
    migrations: [Initial1798700000000],
    synchronize: false,
  };
}
