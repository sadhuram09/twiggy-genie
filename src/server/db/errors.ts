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
