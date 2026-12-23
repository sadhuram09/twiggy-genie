/**
 * pnpm db:migrate            apply pending migrations to DATABASE_URL (forward only)
 * pnpm db:status             report applied/pending migrations; exit 1 if any are pending
 */
import { describeDbError } from '../../src/server/db/errors.js';
import { migrationStatus, runMigrations } from '../../src/server/db/migrate.js';

const url = process.env['DATABASE_URL'];
if (!url) {
  console.error('DATABASE_URL is not set');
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
