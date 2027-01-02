import type { DataSourceOptions } from 'typeorm';
import { ApiKeyEntity, AppEntity, AttemptEntity, ModelEntity, RequestEntity } from './entities.js';
import { Initial1798700000000 } from './migrations/1798700000000-initial.js';
import { AppsAndKeys1798800000000 } from './migrations/1798800000000-apps-and-keys.js';
import { SecondFakeModel1798900000000 } from './migrations/1798900000000-second-fake-model.js';
import { ServersAndAudit1799000000000 } from './migrations/1799000000000-servers-and-audit.js';
import { FirstWordCheck1799100000000 } from './migrations/1799100000000-first-word-check.js';

export function databaseOptions(url: string): DataSourceOptions {
  return {
    type: 'postgres',
    url,
    entities: [AppEntity, ApiKeyEntity, ModelEntity, RequestEntity, AttemptEntity],
    migrations: [
      Initial1798700000000,
      AppsAndKeys1798800000000,
      SecondFakeModel1798900000000,
      ServersAndAudit1799000000000,
      FirstWordCheck1799100000000,
    ],
    synchronize: false,
    // Without these, a database that hangs would also hang every request.
    extra: { connectionTimeoutMillis: 2000, query_timeout: 10_000 },
  };
}
