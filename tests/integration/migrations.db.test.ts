import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../../src/server/db/client.js';
import { migrationStatus, runMigrations } from '../../src/server/db/migrate.js';
import { assertDisposableDatabase, resetTestDatabase, testDatabaseUrl } from './db-helpers.js';

const EXPECTED_TABLES = [
  'addresses',
  'approval_challenges',
  'auth_tokens',
  'cart_items',
  'carts',
  'catalog_imports',
  'confirmations',
  'dishes',
  'genie_conversations',
  'genie_held_confirmations',
  'genie_messages',
  'idempotency_keys',
  'order_items',
  'order_status_events',
  'orders',
  'profiles',
  'rate_limit_buckets',
  'restaurants',
  'tool_audit',
  'user_allergens',
  'users',
];

describe('reset guard', () => {
  it('refuses to reset a database whose name is not disposable', () => {
    expect(() => assertDisposableDatabase('postgres://u@h:5432/twiggy')).toThrow(/refusing/);
    expect(() => assertDisposableDatabase('postgres://u@h:5432/production')).toThrow(/refusing/);
    expect(() => assertDisposableDatabase('postgres://u@h:5432/twiggy_test')).not.toThrow();
  });
});

describe.skipIf(!testDatabaseUrl)('migrations against a fresh PostgreSQL', () => {
  const db = createDatabase(testDatabaseUrl, { max: 2 });
  beforeAll(() => resetTestDatabase());
  afterAll(() => db.close());

  it('reports every migration pending on an empty database', async () => {
    const s = await migrationStatus(testDatabaseUrl);
    expect(s).toMatchObject({ expected: 9, applied: 0, unknownApplied: 0 });
    expect(s.pending).toEqual([
      '0000_catalog_identity_checkout',
      '0001_immutable_order_snapshots',
      '0002_m2_auth_cart_checkout',
      '0003_order_lifecycle_guards',
      '0004_mcp_tool_audit',
      '0005_genie_conversations',
      '0006_m7_order_history_pref',
      '0007_v2_2_genie_held_confirmations',
      '0008_v2_3_distributed_state',
    ]);
  });

  it('applies all migrations, including when two runners start at once', async () => {
    const [a, b] = await Promise.all([
      runMigrations(testDatabaseUrl),
      runMigrations(testDatabaseUrl),
    ]);
    expect(a.pending).toEqual([]);
    expect(b.pending).toEqual([]);
    const tables = await db.sql<{ table_name: string }[]>`
      select table_name from information_schema.tables
      where table_schema = 'public' order by table_name`;
    expect(tables.map((t) => t.table_name)).toEqual(EXPECTED_TABLES);
    const [journal] = await db.sql<
      { n: number }[]
    >`select count(*)::int as n from drizzle.__drizzle_migrations`;
    expect(journal?.n).toBe(9);
  });

  it('is a no-op when re-run', async () => {
    const before =
      await db.sql`select id, hash, created_at from drizzle.__drizzle_migrations order by id`;
    const s = await runMigrations(testDatabaseUrl);
    expect(s).toMatchObject({ expected: 9, applied: 9, pending: [] });
    const after =
      await db.sql`select id, hash, created_at from drizzle.__drizzle_migrations order by id`;
    expect(after).toEqual(before);
  });

  it('installs the immutability and lifecycle triggers', async () => {
    const triggers = await db.sql<{ tgname: string }[]>`
      select tgname from pg_trigger where not tgisinternal order by tgname`;
    expect(triggers.map((t) => t.tgname)).toEqual([
      'order_items_immutable',
      'order_status_events_immutable',
      'orders_no_delete',
      'orders_snapshot_immutable',
    ]);
  });
});
