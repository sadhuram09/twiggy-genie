import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { HardReasonCode, Violation } from '../domain/safety.js';
import { HttpError } from '../http/errors.js';

/**
 * Domain errors with stable reason codes. Services throw these inside transactions, so a
 * rejected operation always rolls back and leaves state unchanged.
 */
export type ErrorCode =
  | HardReasonCode
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'INVALID_CREDENTIALS'
  | 'REGISTRATION_FAILED'
  | 'CONFIRMATION_NOT_FOUND'
  | 'CONFIRMATION_EXPIRED'
  | 'PREVIEW_STALE'
  | 'CANCEL_NOT_ALLOWED'
  | 'SPENDING_LIMIT_LOCKED'
  | 'RATE_LIMITED'
  | 'CSRF_REJECTED'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'CATALOG_NOT_READY'
  | 'SERVICE_UNAVAILABLE'
  | 'CONVERSATION_BUSY'
  | 'CONVERSATION_FULL'
  | 'GENIE_UNAVAILABLE'
  | 'NO_PENDING_ACTION'
  | 'OUTCOME_UNKNOWN'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'CONVERSATION_LEASE_LOST';

const STATUS: Record<ErrorCode, ContentfulStatusCode> = {
  VALIDATION_ERROR: 400,
  UNSUPPORTED_MEDIA_TYPE: 415,
  UNAUTHENTICATED: 401,
  INVALID_CREDENTIALS: 401,
  FORBIDDEN: 403,
  CSRF_REJECTED: 403,
  SPENDING_LIMIT_LOCKED: 403,
  NOT_FOUND: 404,
  CONFIRMATION_NOT_FOUND: 404,
  REGISTRATION_FAILED: 409,
  CART_RESTAURANT_CONFLICT: 409,
  PREVIEW_STALE: 409,
  CANCEL_NOT_ALLOWED: 409,
  CONVERSATION_BUSY: 409,
  CONVERSATION_FULL: 409,
  NO_PENDING_ACTION: 409,
  IDEMPOTENCY_IN_PROGRESS: 409,
  CONVERSATION_LEASE_LOST: 409,
  IDEMPOTENCY_KEY_REUSED: 422,
  OUTCOME_UNKNOWN: 503,
  CONFIRMATION_EXPIRED: 410,
  RESTAURANT_CLOSED: 422,
  OUT_OF_DELIVERY_AREA: 422,
  DIET_CONFLICT: 422,
  ALLERGEN_CONFLICT: 422,
  ALLERGEN_UNVERIFIABLE: 422,
  CART_LIMIT: 422,
  CART_EMPTY: 422,
  BUDGET_EXCEEDED: 422,
  RATE_LIMITED: 429,
  CATALOG_NOT_READY: 503,
  SERVICE_UNAVAILABLE: 503,
  GENIE_UNAVAILABLE: 503,
};

const RETRYABLE = new Set<ErrorCode>([
  'RATE_LIMITED',
  'CATALOG_NOT_READY',
  'SERVICE_UNAVAILABLE',
  'CONVERSATION_BUSY',
  'GENIE_UNAVAILABLE',
  'IDEMPOTENCY_IN_PROGRESS',
]);

export class DomainError extends HttpError {
  constructor(
    readonly reason: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(STATUS[reason], reason, message, details, RETRYABLE.has(reason));
    this.name = 'DomainError';
  }
}

/** Order in which simultaneous hard violations are reported (most fundamental first). */
const PRIORITY: readonly HardReasonCode[] = [
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'CART_EMPTY',
  'OUT_OF_DELIVERY_AREA',
  'RESTAURANT_CLOSED',
  'DIET_CONFLICT',
  'ALLERGEN_CONFLICT',
  'ALLERGEN_UNVERIFIABLE',
  'CART_RESTAURANT_CONFLICT',
  'CART_LIMIT',
  'BUDGET_EXCEEDED',
];

/** Throws one DomainError carrying every violation; the headline code follows PRIORITY. */
export function throwViolations(violations: readonly Violation[]): never {
  const sorted = [...violations].sort(
    (a, b) => PRIORITY.indexOf(a.code) - PRIORITY.indexOf(b.code),
  );
  const head = sorted[0]!;
  throw new DomainError(head.code, head.message, {
    violations: sorted.map((v) => ({ code: v.code, message: v.message, ...(v.details ?? {}) })),
  });
}
