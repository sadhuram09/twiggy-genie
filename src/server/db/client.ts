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
  /** Resolves when `SELECT 1` succeeds within the timeout; rejects otherwise. */
  ping(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(databaseUrl: string, options: { max?: number } = {}): Database {
  const sql = postgres(databaseUrl, {
    max: options.max ?? 10,
    idle_timeout: 30,
    connect_timeout: 5,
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
