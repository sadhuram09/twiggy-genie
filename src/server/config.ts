import { z } from 'zod';

/**
 * Environment configuration, validated once at startup.
 * Only variables that the current milestone actually uses are declared here;
 * planned variables are documented in .env.example and added when their feature lands.
 */
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    HOST: z.string().min(1).optional(),
    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    DATABASE_URL: z
      .url({ protocol: /^postgres(ql)?$/, error: 'DATABASE_URL must be a postgres:// URL' })
      .optional(),
    PUBLIC_URL: z.url({ protocol: /^https?$/ }).optional(),
    WEB_DIST_DIR: z.string().min(1).default('dist/web'),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(10_000),
    /** Trust one reverse proxy hop (Render) for the client IP used in rate limits. */
    TRUST_PROXY: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** With TRUST_PROXY: an edge header carrying the client address (e.g. cf-connecting-ip). */
    CLIENT_IP_HEADER: z
      .string()
      .regex(/^[a-z0-9-]{1,40}$/)
      .optional(),
    /** Set by Render: the deployed commit, reported (short) by /healthz. */
    RENDER_GIT_COMMIT: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .optional(),
    /** Set by Render for web services; the default for PUBLIC_URL. */
    RENDER_EXTERNAL_URL: z.url({ protocol: /^https$/ }).optional(),
    /** New accounts per day in total (eval tokens + registrations). */
    ACCOUNTS_PER_DAY: z.coerce.number().int().min(100).max(100_000).default(5_000),
    /** Lifecycle compression for the simulated delivery (0.1: 43 minutes → about 4.3). */
    SIM_TIME_SCALE: z.coerce.number().gt(0).max(1).default(0.1),
    CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(60).max(3_600).default(600),
    /**
     * Extra browser origins allowed to call /mcp (comma-separated, e.g. a local MCP Inspector
     * UI). PUBLIC_URL's origin is always allowed; requests without an Origin header (non-browser
     * MCP clients) are always allowed and still need a bearer token.
     */
    MCP_ALLOWED_ORIGINS: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.url({ protocol: /^(https?|chrome-extension|moz-extension)$/ })).max(20)),
    MCP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
    /**
     * Genie (M4). The provider is chosen from GENIE_PROVIDER, else from whichever API key is set
     * (GOOGLE_GENERATIVE_AI_API_KEY, then GROQ_API_KEY). Keys are read by the provider SDK from
     * the environment and are never copied into this object.
     */
    GENIE_PROVIDER: z.enum(['google', 'groq', 'none']).optional(),
    /** Concurrent scrypt derivations (≈128 MiB each). Use 1 on a 512 MB instance. */
    AUTH_HASH_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
    GENIE_MODEL: z
      .string()
      .regex(/^[A-Za-z0-9._:/-]{1,100}$/)
      .optional(),
    /** Same-provider model used only when the primary is rate-limited or overloaded before acting. */
    GENIE_FALLBACK_MODEL: z
      .string()
      .regex(/^[A-Za-z0-9._:/-]{1,100}$/)
      .optional(),
    /**
     * Cross-provider fallbacks after the primary (and GENIE_FALLBACK_MODEL), in order:
     * "google:<model>,groq:<model>" (at most 3). An entry whose provider key is unset is skipped.
     */
    GENIE_FALLBACKS: z
      .string()
      .regex(
        /^(?:(?:google|groq):[A-Za-z0-9._/-]{1,100})(?:\s*,\s*(?:google|groq):[A-Za-z0-9._/-]{1,100}){0,2}$/,
      )
      .optional(),
    /** MCP endpoint Genie connects to; defaults to this server's own loopback /mcp. */
    GENIE_MCP_URL: z.url({ protocol: /^https?$/ }).optional(),
    GENIE_MAX_STEPS: z.coerce.number().int().min(1).max(12).default(8),
    GENIE_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(128).max(8_192).default(1_024),
    GENIE_TURN_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(120_000).default(45_000),
    /** A1-09: model turns running at once in this process (beyond it: a recoverable "busy"). */
    GENIE_MAX_CONCURRENT_TURNS: z.coerce.number().int().min(1).max(64).default(8),
    /** Per-user Genie turns per hour (each turn may make several model calls). */
    GENIE_TURNS_PER_HOUR: z.coerce.number().int().min(1).max(1_000).default(60),
    GENIE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    /**
     * V2.2 durable confirmations (docs/v2/V2_2_DURABLE_CONFIRMATIONS.md). Keys:
     * "<id>:<base64 of 32 random bytes>", comma-separated; the active id seals new entries. Secret:
     * set in the host's secret store, never in the repository or the database.
     */
    GENIE_VAULT: z.enum(['durable', 'memory']).optional(),
    GENIE_VAULT_KEYS: z.string().max(4_096).optional(),
    GENIE_VAULT_ACTIVE_KEY_ID: z.string().max(64).optional(),
    /** V2.3 (K-04): the renewable conversation lease (renewed every third of it). */
    GENIE_LEASE_MS: z.coerce.number().int().min(3_000).max(300_000).default(30_000),
    /**
     * V2.3 database safety: server-side limits on every pooled connection (0 disables one) and
     * the longest a transaction waits for a connection. See docs/v2/V2_3_DISTRIBUTED_STATE.md.
     */
    DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(10),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(15_000),
    DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(5_000),
    DB_IDLE_TX_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(30_000),
    DB_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(10_000),
    /**
     * V2.3 shared rate limits: 'postgres' counts across every instance (default); 'memory' is
     * the V1 per-instance behaviour, kept only as a rollback.
     */
    RATE_LIMIT_STORE: z.enum(['postgres', 'memory']).default('postgres'),
    /** Instances serving traffic; the local per-request API budget is divided by it. */
    RATE_LIMIT_INSTANCES: z.coerce.number().int().min(1).max(64).default(1),
  })
  .transform((env) => ({
    ...env,
    // On Render the public HTTPS origin is known to the platform; an explicit value wins.
    PUBLIC_URL: env.PUBLIC_URL ?? env.RENDER_EXTERNAL_URL,
    // Render (and most PaaS) require binding all interfaces; locally we stay on loopback.
    HOST: env.HOST ?? (env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
  }));

export type Config = z.infer<typeof EnvSchema>;
export type LogLevel = (typeof LOG_LEVELS)[number];

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Parses the given environment. Error messages name variables but never echo their values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings as unset so `DATABASE_URL=` in a .env file means "not configured".
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid environment configuration: ${problems}`);
  }
  return parsed.data;
}
