/**
 * pnpm db:seed — verify, validate and ingest the official catalogue into DATABASE_URL.
 *
 * Steps: checksum-verify restaurants.json and dishes.json against the committed manifest →
 * validate every record (schema, duplicates, references, expected counts 120/3000/6) →
 * one transaction of idempotent upserts → post-condition check → summary on stdout.
 * Only catalogue tables are written. Safe to run repeatedly.
 * Options: --dry-run validates and prints the summary without touching the database.
 */
import { ingestCatalog } from '../../src/server/catalog/ingest.js';
import { describeDbError } from '../../src/server/db/errors.js';
import { createDatabase } from '../../src/server/db/client.js';
import { migrationStatus } from '../../src/server/db/migrate.js';
import { loadOfficialDataset } from '../dataset/official.js';

const dryRun = process.argv.includes('--dry-run');

try {
  const { parsed, datasetSha256, fileDigests } = await loadOfficialDataset();
  const validation = {
    restaurants_valid: parsed.validation.restaurantsChecked,
    dishes_valid: parsed.validation.dishesChecked,
    cities: new Set(parsed.restaurants.map((r) => r.city)).size,
    injection_flagged: parsed.validation.injectionFlagged,
  };
  if (dryRun) {
    console.log(
      JSON.stringify({ action: 'validate', datasetSha256, fileDigests, validation }, null, 2),
    );
    process.exit(0);
  }
  // The catalogue owner role seeds; the runtime role (DATABASE_URL) may only read and write rows.
  const url = process.env['MIGRATION_DATABASE_URL'] || process.env['DATABASE_URL'];
  if (!url) {
    console.error('MIGRATION_DATABASE_URL or DATABASE_URL must be set');
    process.exit(2);
  }
  const status = await migrationStatus(url);
  if (status.pending.length > 0) {
    console.error(
      `database has pending migrations (${status.pending.join(', ')}); run pnpm db:migrate`,
    );
    process.exit(1);
  }
  const db = createDatabase(url, { max: 2 });
  try {
    const summary = await ingestCatalog(db, parsed, datasetSha256);
    console.log(JSON.stringify({ action: 'ingest', fileDigests, validation, ...summary }, null, 2));
  } finally {
    await db.close();
  }
} catch (error) {
  console.error(`seed failed: ${describeDbError(error)}`);
  process.exit(1);
}
