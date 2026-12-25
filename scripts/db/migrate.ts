/**
 * pnpm db:migrate            apply pending migrations (forward only) to MIGRATION_DATABASE_URL,
 *                            or DATABASE_URL when unset (the runtime may use a role without DDL)
 * pnpm db:status             report applied/pending migrations; exit 1 if any are pending
 */
import { describeDbError } from '../../src/server/db/errors.js';
import { migrationStatus, runMigrations } from '../../src/server/db/migrate.js';

const url = process.env['MIGRATION_DATABASE_URL'] || process.env['DATABASE_URL'];
if (!url) {
  console.error('MIGRATION_DATABASE_URL or DATABASE_URL must be set');
  process.exit(2);
}
const statusOnly = process.argv.includes('--status');

try {
  const status = statusOnly ? await migrationStatus(url) : await runMigrations(url);
  console.log(JSON.stringify({ action: statusOnly ? 'status' : 'migrate', ...status }));
  if (status.pending.length > 0 || status.unknownApplied > 0) process.exit(1);
} catch (error) {
  // Print the message only: errors from the driver can include connection details.
  console.error(`migration failed: ${describeDbError(error)}`);
  process.exit(1);
}
