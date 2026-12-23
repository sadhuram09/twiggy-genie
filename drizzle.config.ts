import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit is used only to GENERATE versioned SQL migrations from src/server/db/schema.ts
 * (`pnpm db:generate`) and to check the migration journal (`pnpm db:check`). It never touches a
 * database: migrations are applied by scripts/db/migrate.ts, which takes an advisory lock and
 * only ever runs forward. No `push`, no `drop`.
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/server/db/schema.ts',
  out: './drizzle',
  strict: true,
  verbose: false,
});
