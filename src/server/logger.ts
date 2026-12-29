import type { LogLevel } from './config.js';

/**
 * Minimal structured JSON logger with mandatory secret redaction.
 * Every record passes through `redact` before serialisation, so callers cannot leak
 * credentials by accident (headers, tokens, confirmation ids, passwords, DSNs).
 */
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY =
  /^(authorization|cookie|set-cookie|x-api-key|password|passwd|password_hash|secret|token|access_token|refresh_token|api_key|apikey|confirmation_id|database_url|session|email|allergens|address|address_snapshot)$/i;

const REDACTED = '[REDACTED]';

const VALUE_PATTERNS: readonly [RegExp, string][] = [
  // Our own opaque credentials and confirmation ids.
  [/\btg_[A-Za-z0-9_-]{8,}/g, 'tg_' + REDACTED],
  [/\bcnf_[A-Za-z0-9_-]{8,}/g, 'cnf_' + REDACTED],
  // Bearer credentials in free text.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ' + REDACTED],
  // Provider API keys (Anthropic, Google, generic sk- keys).
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, REDACTED],
  // Credentials embedded in connection strings: scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
];

export function redactString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of VALUE_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function withoutParams(message: string): string {
  const at = message.indexOf('\nparams:');
  return at < 0 ? message : `${message.slice(0, at)}\nparams: ${REDACTED}`;
}

function errorCode(value: unknown): string | null {
  const code = (value as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? code : null;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[Truncated]';
  if (typeof value === 'string') return redactString(value);
  if (value instanceof Error) {
    // The ORM appends the bound parameters to a failed query's message (token hashes, e-mail
    // addresses, ...): they never reach the log. The SQLSTATE or driver code is kept.
    const code = errorCode(value) ?? errorCode((value as { cause?: unknown }).cause);
    return {
      name: value.name,
      message: redactString(withoutParams(value.message)),
      ...(code ? { code } : {}),
    };
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redact(inner, depth + 1);
    }
    return out;
  }
  return value;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export type LogSink = (line: string) => void;

const defaultSink: LogSink = (line) => {
  process.stdout.write(line + '\n');
};

export function createLogger(
  level: LogLevel = 'info',
  sink: LogSink = defaultSink,
  bindings: Record<string, unknown> = {},
): Logger {
  const threshold = LEVEL_ORDER[level];
  const write = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_ORDER[lvl] < threshold) return;
    const record = redact({
      time: new Date().toISOString(),
      level: lvl,
      msg,
      ...bindings,
      ...fields,
    });
    sink(JSON.stringify(record));
  };
  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    child: (extra) => createLogger(level, sink, { ...bindings, ...extra }),
  };
}
