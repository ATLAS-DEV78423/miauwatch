import type { logger } from '@logger';

import type { Database } from '@database/database';
import type { ConfigService } from '@mytypes/configuration';

/**
 * What a migration may use: the initialized database, a logger and, for a migration that follows
 * a setting, the configuration (absent in tests: use the setting's default).
 */
export interface MigrationContext {
  db: Database;
  logger: typeof logger;
  config?: Pick<ConfigService, 'get'>;
}

/**
 * A data migration. It runs once per database, in array order, and must be a no-op on an
 * empty database. It must also be safe to run again: a crash after it finishes but before the
 * version is saved runs it a second time.
 */
export type Migration = (context: MigrationContext) => Promise<void>;
