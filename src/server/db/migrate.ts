import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { migrate } from 'drizzle-orm/postgres-js/migrator';

import { createDatabase } from './client.js';

/**
 * Forward-only migration runner. Applies the committed SQL in ./drizzle under a PostgreSQL
 * advisory lock (so two instances starting together cannot race), using drizzle's journal
 * table `drizzle.__drizzle_migrations`. It never drops, truncates or resets anything.
 */
export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../../../drizzle');
const LOCK_KEY = 7_231_906_411; // arbitrary constant, unique to this application

export interface MigrationStatus {
  readonly expected: number;
  readonly applied: number;
  readonly pending: readonly string[];
  /** Applied rows the journal does not know about (database ahead of this code). */
  readonly unknownApplied: number;
}

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

async function readJournal(dir: string): Promise<JournalEntry[]> {
  const raw = await readFile(path.join(dir, 'meta', '_journal.json'), 'utf8');
  const parsed = JSON.parse(raw) as { entries?: JournalEntry[] };
  if (!Array.isArray(parsed.entries)) throw new Error('migration journal is malformed');
  return parsed.entries;
}

export async function runMigrations(
  databaseUrl: string,
  dir: string = MIGRATIONS_DIR,
): Promise<MigrationStatus> {
  const db = createDatabase(databaseUrl, { max: 1 });
  try {
    await db.sql`select pg_advisory_lock(${LOCK_KEY})`;
    try {
      await migrate(db.orm, { migrationsFolder: dir });
    } finally {
      await db.sql`select pg_advisory_unlock(${LOCK_KEY})`;
    }
    return await statusWith(db.sql, dir);
  } finally {
    await db.close();
  }
}

export async function migrationStatus(
  databaseUrl: string,
  dir: string = MIGRATIONS_DIR,
): Promise<MigrationStatus> {
  const db = createDatabase(databaseUrl, { max: 1 });
  try {
    return await statusWith(db.sql, dir);
  } finally {
    await db.close();
  }
}

async function statusWith(
  sql: ReturnType<typeof createDatabase>['sql'],
  dir: string,
): Promise<MigrationStatus> {
  const journal = await readJournal(dir);
  const [exists] = await sql<{ present: boolean }[]>`
    select to_regclass('drizzle.__drizzle_migrations') is not null as present`;
  const appliedMillis = new Set<number>();
  if (exists?.present) {
    const rows = await sql<{ created_at: string }[]>`
      select created_at::text from drizzle.__drizzle_migrations`;
    rows.forEach((r) => appliedMillis.add(Number(r.created_at)));
  }
  const known = new Set(journal.map((e) => e.when));
  return {
    expected: journal.length,
    applied: journal.filter((e) => appliedMillis.has(e.when)).length,
    pending: journal.filter((e) => !appliedMillis.has(e.when)).map((e) => e.tag),
    unknownApplied: [...appliedMillis].filter((m) => !known.has(m)).length,
  };
}
