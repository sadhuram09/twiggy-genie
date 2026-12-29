import { and, desc, eq, gt, isNull, lt, or } from 'drizzle-orm';
import { z } from 'zod';

import { authTokens, users } from '../db/schema.js';
import { classifyDbError } from '../db/errors.js';
import type { WriteFence } from '../db/fence.js';
import { runFenced } from '../db/fence.js';
import type { CommerceDeps } from '../commerce/context.js';
import { withTx } from '../commerce/context.js';
import { DomainError } from '../commerce/errors.js';
import { AllergensInput, CityInput, DietInput, InrAmount } from '../commerce/inputs.js';
import { createProfileRows } from '../commerce/profile.js';
import { BEARER_TOKEN_RE, randomOpaque, sha256 } from './crypto.js';
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  dummyHash,
  hashPassword,
  needsRehash,
  verifyPassword,
} from './passwords.js';

/**
 * Identity and credentials. Every request resolves the user ONLY from a validated credential
 * (bearer token or session cookie, both opaque `tg_…` tokens stored as SHA-256); no endpoint
 * accepts a user id from the request body.
 *
 * Token kinds and lifetimes:
 *   session  7 days   browser login (httpOnly cookie); may change profile, address, limits
 *   mcp      60 days  external MCP clients and evaluation users (covers judging to Jan 31)
 *   genie    15 min   reserved for Genie's own loopback MCP client (M4)
 */
export type TokenKind = 'session' | 'mcp' | 'genie';
export const TOKEN_TTL_MS: Readonly<Record<TokenKind, number>> = {
  session: 7 * 24 * 3600_000,
  mcp: 60 * 24 * 3600_000,
  genie: 15 * 60_000,
};
/** last_used_at is refreshed at most this often, to avoid a write per request. */
const LAST_USED_GRANULARITY_MS = 60_000;

export interface AuthContext {
  readonly userId: string;
  readonly tokenId: string;
  readonly kind: TokenKind;
  readonly expiresAt: Date;
  /** V2.3: the conversation lease a Genie token is bound to; its writes are fenced by it. */
  readonly fence?: WriteFence;
}

const ProfileFields = {
  diet: DietInput,
  allergens: AllergensInput.default([]),
  city: CityInput,
};

/** POST /api/eval/token body (official contract). Unknown fields are ignored, not rejected. */
export const EvalTokenSchema = z.object({
  ...ProfileFields,
  budget: InrAmount.nullable().optional(),
});

const Email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'must be an e-mail address');
const Password = z.string().min(PASSWORD_MIN).max(PASSWORD_MAX);

export const RegisterSchema = z
  .object({
    email: Email,
    password: Password,
    ...ProfileFields,
    default_budget_inr: InrAmount.nullable().optional(),
  })
  .strict();

export const LoginSchema = z
  .object({ email: Email, password: z.string().max(PASSWORD_MAX) })
  .strict();

export interface IssuedToken {
  readonly token: string;
  readonly tokenId: string;
  readonly kind: TokenKind;
  readonly expiresAt: Date;
}

export class AuthService {
  constructor(private readonly deps: CommerceDeps) {}

  /** Resolves a presented token; null for malformed, unknown, expired, revoked or disabled. */
  async authenticate(token: string): Promise<AuthContext | null> {
    if (!BEARER_TOKEN_RE.test(token)) return null;
    const now = this.deps.clock();
    const lookup = () =>
      this.deps.db.orm
        .select({
          id: authTokens.id,
          userId: authTokens.userId,
          kind: authTokens.kind,
          expiresAt: authTokens.expiresAt,
          lastUsedAt: authTokens.lastUsedAt,
          leaseConversationId: authTokens.leaseConversationId,
          leaseToken: authTokens.leaseToken,
        })
        .from(authTokens)
        .innerJoin(users, eq(users.id, authTokens.userId))
        .where(
          and(
            eq(authTokens.tokenHash, sha256(token)),
            isNull(authTokens.revokedAt),
            gt(authTokens.expiresAt, now),
            isNull(users.disabledAt),
          ),
        );
    let rows: Awaited<ReturnType<typeof lookup>>;
    try {
      try {
        rows = await lookup();
      } catch (error) {
        // V2.3 (O-01): the first query of a request is the one most likely to meet a connection
        // that the server has just closed. This read is safe to repeat, once.
        if (classifyDbError(error) !== 'connection') throw error;
        rows = await lookup();
      }
      const [found] = rows;
      if (
        found &&
        (!found.lastUsedAt || now.getTime() - found.lastUsedAt.getTime() > LAST_USED_GRANULARITY_MS)
      ) {
        await this.deps.db.orm
          .update(authTokens)
          .set({ lastUsedAt: now })
          .where(eq(authTokens.id, found.id));
      }
    } catch (error) {
      // Authentication only reads (the last-used time is advisory): when the database cannot be
      // reached, nothing was changed and the whole request is safe to retry.
      if (classifyDbError(error) === 'other') throw error;
      throw new DomainError(
        'SERVICE_UNAVAILABLE',
        'The database was briefly unavailable; nothing was changed. Please retry.',
        { rolled_back: true },
      );
    }
    const [row] = rows;
    if (!row) return null;
    const fence =
      row.leaseConversationId && row.leaseToken
        ? { conversationId: row.leaseConversationId, leaseToken: row.leaseToken }
        : undefined;
    return {
      userId: row.userId,
      tokenId: row.id,
      kind: row.kind,
      expiresAt: row.expiresAt,
      ...(fence ? { fence } : {}),
    };
  }

  /**
   * Official evaluation contract: every call creates a fresh, isolated user with the given
   * profile and a simulated delivery location at the assumed city centre, and returns an MCP
   * bearer token. Identical requests always produce distinct users.
   */
  async createEvaluationUser(input: z.output<typeof EvalTokenSchema>): Promise<IssuedToken> {
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => {
      const [user] = await tx
        .insert(users)
        .values({ origin: 'eval', createdAt: now })
        .returning({ id: users.id });
      await createProfileRows(
        tx,
        user!.id,
        {
          diet: input.diet,
          city: input.city,
          allergens: input.allergens,
          budgetPaise: input.budget ?? null,
        },
        { simulatedAddress: true, now },
      );
      return this.#issue(tx, user!.id, 'mcp', now);
    });
  }

  async register(
    input: z.output<typeof RegisterSchema>,
  ): Promise<IssuedToken & { userId: string }> {
    const passwordHash = await hashPassword(input.password);
    const now = this.deps.clock();
    try {
      return await withTx(this.deps.db, async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({ origin: 'web', email: input.email, passwordHash, createdAt: now })
          .returning({ id: users.id });
        await createProfileRows(
          tx,
          user!.id,
          {
            diet: input.diet,
            city: input.city,
            allergens: input.allergens,
            budgetPaise: input.default_budget_inr ?? null,
          },
          { simulatedAddress: false, now },
        );
        return { ...(await this.#issue(tx, user!.id, 'session', now)), userId: user!.id };
      });
    } catch (error) {
      const code =
        (error as { cause?: { code?: string }; code?: string }).cause?.code ??
        (error as { code?: string }).code;
      if (code === '23505') {
        // Generic message: does not say whether the e-mail exists (see limits in the M2 doc).
        throw new DomainError(
          'REGISTRATION_FAILED',
          'Could not create an account with these details.',
        );
      }
      throw error;
    }
  }

  /** Constant-work login: an unknown e-mail still runs one scrypt verification. */
  async login(input: z.output<typeof LoginSchema>): Promise<IssuedToken & { userId: string }> {
    const [user] = await this.deps.db.orm
      .select({ id: users.id, hash: users.passwordHash, disabledAt: users.disabledAt })
      .from(users)
      .where(and(eq(users.email, input.email), eq(users.origin, 'web')));
    const ok = await verifyPassword(input.password, user?.hash ?? (await dummyHash()));
    if (!user || !ok || user.disabledAt) {
      throw new DomainError('INVALID_CREDENTIALS', 'Incorrect e-mail or password.');
    }
    if (user.hash && needsRehash(user.hash)) {
      // Upgrade older parameters now that the plaintext is known to be correct. Guarded on the
      // old value, so a concurrent password change is never overwritten.
      const upgraded = await hashPassword(input.password);
      await this.deps.db.orm
        .update(users)
        .set({ passwordHash: upgraded })
        .where(and(eq(users.id, user.id), eq(users.passwordHash, user.hash)));
    }
    const now = this.deps.clock();
    return withTx(this.deps.db, async (tx) => ({
      ...(await this.#issue(tx, user.id, 'session', now)),
      userId: user.id,
    }));
  }

  /** Issues an additional token for the authenticated user (e.g. an MCP token for a client). */
  async issueToken(
    userId: string,
    kind: TokenKind,
    opts: { fence?: WriteFence } = {},
  ): Promise<IssuedToken> {
    if (opts.fence && kind !== 'genie') throw new Error('only Genie tokens carry a lease');
    const now = this.deps.clock();
    // Not fenced itself: a turn whose lease is already gone gets a token that can do nothing.
    return runFenced(null, () =>
      withTx(this.deps.db, (tx) => this.#issue(tx, userId, kind, now, opts.fence)),
    );
  }

  /** Revokes one of the caller's own tokens. Returns false if it is not theirs (or unknown). */
  async revoke(userId: string, tokenId: string): Promise<boolean> {
    if (!z.uuid().safeParse(tokenId).success) return false;
    const rows = await this.deps.db.orm
      .update(authTokens)
      .set({ revokedAt: this.deps.clock() })
      .where(
        and(
          eq(authTokens.id, tokenId),
          eq(authTokens.userId, userId),
          isNull(authTokens.revokedAt),
        ),
      )
      .returning({ id: authTokens.id });
    return rows.length > 0;
  }

  async revokeAll(userId: string): Promise<number> {
    const rows = await this.deps.db.orm
      .update(authTokens)
      .set({ revokedAt: this.deps.clock() })
      .where(and(eq(authTokens.userId, userId), isNull(authTokens.revokedAt)))
      .returning({ id: authTokens.id });
    return rows.length;
  }

  /** Token metadata only; plaintext tokens are never stored, so they cannot be listed. */
  async listTokens(userId: string): Promise<
    {
      id: string;
      kind: TokenKind;
      created_at: string;
      expires_at: string;
      last_used_at: string | null;
    }[]
  > {
    const now = this.deps.clock();
    const rows = await this.deps.db.orm
      .select()
      .from(authTokens)
      .where(
        and(
          eq(authTokens.userId, userId),
          isNull(authTokens.revokedAt),
          gt(authTokens.expiresAt, now),
        ),
      )
      .orderBy(desc(authTokens.createdAt));
    return rows.map((t) => ({
      id: t.id,
      kind: t.kind,
      created_at: t.createdAt.toISOString(),
      expires_at: t.expiresAt.toISOString(),
      last_used_at: t.lastUsedAt ? t.lastUsedAt.toISOString() : null,
    }));
  }

  async getUser(userId: string): Promise<{ id: string; origin: string; email: string | null }> {
    const [u] = await this.deps.db.orm
      .select({ id: users.id, origin: users.origin, email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    if (!u) throw new DomainError('UNAUTHENTICATED', 'Authentication required');
    return u;
  }

  /** Deletes expired or long-revoked token rows (housekeeping; safe to run any time). */
  async purgeExpiredTokens(): Promise<number> {
    const now = this.deps.clock();
    const cutoff = new Date(now.getTime() - 30 * 24 * 3600_000);
    const rows = await this.deps.db.orm
      .delete(authTokens)
      .where(or(lt(authTokens.expiresAt, now), lt(authTokens.revokedAt, cutoff)))
      .returning({ id: authTokens.id });
    return rows.length;
  }

  async #issue(
    tx: Parameters<Parameters<CommerceDeps['db']['orm']['transaction']>[0]>[0],
    userId: string,
    kind: TokenKind,
    now: Date,
    fence?: WriteFence,
  ): Promise<IssuedToken> {
    const token = randomOpaque('tg_');
    const expiresAt = new Date(now.getTime() + TOKEN_TTL_MS[kind]);
    const [row] = await tx
      .insert(authTokens)
      .values({
        userId,
        kind,
        tokenHash: sha256(token),
        createdAt: now,
        expiresAt,
        ...(fence
          ? { leaseConversationId: fence.conversationId, leaseToken: fence.leaseToken }
          : {}),
      })
      .returning({ id: authTokens.id });
    return { token, tokenId: row!.id, kind, expiresAt };
  }
}
