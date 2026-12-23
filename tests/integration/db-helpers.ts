import postgres from 'postgres';

import type { ParsedDataset } from '../../src/server/catalog/dataset.js';
import { parseDataset } from '../../src/server/catalog/dataset.js';

/**
 * Integration tests run only against TEST_DATABASE_URL, and only if its database name ends in
 * `_test` or `_ci`. Resetting drops and recreates the public and drizzle schemas, so the guard
 * makes it impossible to point these tests at a development or production database.
 */
export const testDatabaseUrl = process.env['TEST_DATABASE_URL'] ?? '';

export function assertDisposableDatabase(url: string): void {
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!/^[a-z0-9_]+_(test|ci)$/.test(name)) {
    throw new Error(`refusing to reset database "${name}": name must end in _test or _ci`);
  }
}

export async function resetTestDatabase(url: string = testDatabaseUrl): Promise<void> {
  assertDisposableDatabase(url);
  const sql = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    await sql.unsafe('drop schema if exists drizzle cascade');
    await sql.unsafe('drop schema if exists public cascade');
    await sql.unsafe('create schema public');
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export const FAKE_SHA = 'a'.repeat(64);

/** A tiny synthetic catalogue (2 restaurants, 3 dishes) for constraint tests. */
export function syntheticDataset(): ParsedDataset {
  const r = (id: string, city: string) => ({
    id,
    name: `Place ${id}`,
    city,
    cuisine: 'Healthy',
    description: 'Healthy favourites, cooked fresh.',
    lat: 18.5,
    lng: 73.8,
    rating: 4.2,
    open_hours: '10:00-23:00',
    is_open: true,
    price_band: 2,
  });
  const d = (id: string, restaurantId: string, price: number) => ({
    id,
    restaurant_id: restaurantId,
    name: `Bowl ${id}`,
    veg_type: 'veg',
    jain_friendly: false,
    spice_level: 1,
    allergens: ['soy'],
    price,
    prep_minutes: 12,
    rating: 4.1,
  });
  return parseDataset(
    [r('R801', 'Pune'), r('R802', 'Pune')],
    [d('D8001', 'R801', 250), d('D8002', 'R801', 120), d('D8003', 'R802', 300)],
  );
}

/** Asserts a promise rejects with a given PostgreSQL SQLSTATE. */
export async function expectSqlState(promise: PromiseLike<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    // Drizzle wraps driver errors (DrizzleQueryError) and keeps the PostgresError as `cause`.
    const e = error as { code?: string; cause?: { code?: string } };
    const actual = e.code ?? e.cause?.code;
    if (actual !== code) {
      throw new Error(`expected SQLSTATE ${code}, got ${actual ?? 'none'}`, { cause: error });
    }
    return;
  }
  throw new Error(`expected SQLSTATE ${code}, but the statement succeeded`);
}

export const SQLSTATE = {
  checkViolation: '23514',
  foreignKeyViolation: '23503',
  uniqueViolation: '23505',
  notNullViolation: '23502',
  restrictViolation: '23001',
  invalidEnum: '22P02',
} as const;
