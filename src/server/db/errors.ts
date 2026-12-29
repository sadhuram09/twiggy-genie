/**
 * Short, parameter-free description of a database error for logs and CLI output.
 * DrizzleQueryError messages embed the full SQL and its parameters (which may include
 * untrusted dataset text or user data), so only the driver's own message and SQLSTATE
 * from `cause` are used.
 */
export function describeDbError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? `${code}: ${cause.message}` : cause.message;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${code}: ${error.message}` : error.message.slice(0, 500);
}

/**
 * V2.3: what a database failure means for the caller.
 * - `connection`: the connection broke (reset, terminated, shut down, connect failure). Work that
 *   had not reached COMMIT was rolled back by the server; work that was committing is uncertain.
 * - `rolled_back`: the server cancelled the statement or transaction (statement, lock or
 *   idle-in-transaction timeout, deadlock, serialization failure). Nothing was committed.
 * - `other`: anything else (constraint violations, bugs): not retryable by default.
 */
export type DbFailure = 'connection' | 'rolled_back' | 'other';

const CONNECTION_CODES = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  '57P01', // admin_shutdown (pg_terminate_backend)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);
const ROLLED_BACK_CODES = new Set([
  '57014', // query_canceled (statement_timeout)
  '55P03', // lock_not_available (lock_timeout)
  '40P01', // deadlock_detected
  '40001', // serialization_failure
  // idle_in_transaction_session_timeout: the server ended the transaction (and the session), so
  // nothing was committed even if the error surfaces when COMMIT is sent.
  '25P03',
]);

function codesOf(error: unknown): string[] {
  const out: string[] = [];
  let e: unknown = error;
  for (let depth = 0; depth < 4 && e && typeof e === 'object'; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') out.push(code);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
}

export function classifyDbError(error: unknown): DbFailure {
  const codes = codesOf(error);
  if (codes.some((c) => ROLLED_BACK_CODES.has(c))) return 'rolled_back';
  if (codes.some((c) => CONNECTION_CODES.has(c) || c.startsWith('08'))) return 'connection';
  return 'other';
}
