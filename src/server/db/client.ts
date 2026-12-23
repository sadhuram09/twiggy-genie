import postgres from 'postgres';

/**
 * Database access for M0 is limited to a connection pool and a readiness probe.
 * Schema, migrations and repositories arrive in M1 (Drizzle).
 */
export interface Database {
  /** Resolves when `SELECT 1` succeeds within the timeout; rejects otherwise. */
  ping(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(databaseUrl: string): Database {
  const sql = postgres(databaseUrl, {
    max: 10,
    idle_timeout: 30,
    connect_timeout: 5,
    // Never let the driver print queries or parameters.
    debug: false,
    onnotice: () => undefined,
  });

  return {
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
