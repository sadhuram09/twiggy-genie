import { drizzle } from 'drizzle-orm/postgres-js';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import * as schema from './schema.js';

export type Orm = PostgresJsDatabase<typeof schema>;
export type Sql = postgres.Sql;

/** A pooled PostgreSQL connection with a Drizzle ORM view over the same pool. */
export interface Database {
  readonly sql: Sql;
  readonly orm: Orm;
  /**
   * V2.3: how long `withTx` waits for a pooled connection before giving up (the transaction is
   * then abandoned before it starts, so it can never run late). null = no limit.
   */
  readonly acquireTimeoutMs: number | null;
  /** Resolves when `SELECT 1` succeeds within the timeout; rejects otherwise. */
  ping(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * libpq-only URL options that postgres.js would otherwise forward to the server as startup
 * parameters (which the server rejects). Hosted providers such as Neon include
 * `channel_binding=require` in their default connection strings; TLS stays governed by sslmode.
 */
const LIBPQ_ONLY_PARAMS = ['channel_binding'];

/**
 * Hosts whose certificates chain to a public CA. postgres.js maps `sslmode=require` to
 * "encrypt but do not verify", so for these hosts it is upgraded to `verify-full`
 * (certificate chain and hostname checked).
 */
const PUBLIC_CA_HOST = /\.neon\.tech$/i;

export function normalizeDatabaseUrl(databaseUrl: string): string {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return databaseUrl;
  }
  const upgradeTls =
    PUBLIC_CA_HOST.test(url.hostname) && url.searchParams.get('sslmode') === 'require';
  if (!upgradeTls && !LIBPQ_ONLY_PARAMS.some((p) => url.searchParams.has(p))) return databaseUrl;
  for (const p of LIBPQ_ONLY_PARAMS) url.searchParams.delete(p);
  if (upgradeTls) url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}

/**
 * V2.3 server-side limits, sent as session parameters when each connection starts, so no query,
 * lock wait or open transaction can hold a pooled connection indefinitely. 0 disables one.
 * Scripts (migrations, catalogue import) create clients without them.
 */
export interface DbTimeouts {
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  acquireTimeoutMs: number;
}

export const SERVER_DB_TIMEOUTS: DbTimeouts = {
  statementTimeoutMs: 15_000,
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 30_000,
  acquireTimeoutMs: 10_000,
};

export function createDatabase(
  databaseUrl: string,
  options: { max?: number; timeouts?: DbTimeouts | null; applicationName?: string } = {},
): Database {
  const t = options.timeouts ?? null;
  const connection: Record<string, string> = {
    application_name: options.applicationName ?? 'twiggy-genie',
  };
  if (t) {
    connection['statement_timeout'] = String(t.statementTimeoutMs);
    connection['lock_timeout'] = String(t.lockTimeoutMs);
    connection['idle_in_transaction_session_timeout'] = String(t.idleInTransactionTimeoutMs);
  }
  const sql = postgres(normalizeDatabaseUrl(databaseUrl), {
    max: options.max ?? 10,
    idle_timeout: 30,
    connect_timeout: 5,
    connection,
    // Never let the driver print queries or parameters.
    debug: false,
    onnotice: () => undefined,
  });
  // NOTE: drizzle installs pass-through parsers/serializers for json/jsonb and date/time types
  // on this client. Raw `sql` queries on the same pool therefore receive timestamps as strings
  // and must pass jsonb values as JSON strings (not sql.json(obj)).
  const orm = drizzle({ client: sql, schema });

  return {
    sql,
    orm,
    acquireTimeoutMs: t && t.acquireTimeoutMs > 0 ? t.acquireTimeoutMs : null,
    async ping(timeoutMs = 2_000) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('database ping timed out')), timeoutMs);
      });
      try {
        await Promise.race([sql`select 1 as ok`, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}
