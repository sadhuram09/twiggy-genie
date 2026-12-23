import type { ContentfulStatusCode } from 'hono/utils/http-status';

/**
 * Error envelope shared by every REST endpoint:
 *   {"error": {"code", "message", "retryable", "request_id", "details"?}}
 * Codes are stable and machine-readable; messages are safe to show to the user and never echo
 * request bodies, secrets or raw database errors. Anything unexpected becomes a generic 500.
 */
export class HttpError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    request_id: string;
    details?: Record<string, unknown>;
  };
}

export function errorBody(
  code: string,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
  retryable = false,
): ErrorBody {
  return {
    error: { code, message, retryable, request_id: requestId, ...(details ? { details } : {}) },
  };
}
