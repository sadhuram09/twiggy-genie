import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import type { LanguageModel } from 'ai';

import type { Config } from '../config.js';

/**
 * LLM provider selection. The orchestrator depends only on the AI SDK `LanguageModel`
 * interface, so a provider is one factory here (replaceable; tests inject a mock model).
 *
 *   google — primary (Gemini API; key GOOGLE_GENERATIVE_AI_API_KEY)
 *   groq   — fallback (key GROQ_API_KEY; GENIE_MODEL must be set explicitly)
 *
 * API keys are read from the environment by this module only to construct the client and are
 * never logged, returned or stored.
 */

/**
 * Verified live on 2026-12-24 (M4.1): streaming, tool calls and usage work and latency is
 * 3–10 s per turn. gemini-3.8-flash was listed for the key but answered 503 "high demand" on
 * every attempt that day; gemini-3.6-flash worked but took 17–54 s for two model calls.
 */
export const DEFAULT_GOOGLE_MODEL = 'gemini-3.5-flash-lite';

export type ProviderName = 'google' | 'groq' | 'mock';

/** One model in the fallback chain. History sent to it is plain text, so it is portable. */
export interface ModelRef {
  provider: ProviderName;
  modelId: string;
  model: LanguageModel;
}

export interface GenieProvider {
  provider: ProviderName;
  modelId: string;
  model: LanguageModel;
  /**
   * Further models, in order, tried when the previous one is rate-limited, overloaded or fails
   * before the turn has produced any text or tool call (so nothing can have happened twice).
   * Built from GENIE_FALLBACK_MODEL (same provider) then GENIE_FALLBACKS (any provider).
   */
  fallbacks?: ModelRef[];
  /**
   * Same-provider model tried once when the primary is rate-limited or overloaded and the turn
   * has not produced any text or tool call yet (so nothing can have happened twice).
   */
  fallback?: { modelId: string; model: LanguageModel };
}

/** Primary first, then every fallback, without duplicates. */
export function modelChain(p: GenieProvider): ModelRef[] {
  const out: ModelRef[] = [{ provider: p.provider, modelId: p.modelId, model: p.model }];
  if (p.fallback) out.push({ provider: p.provider, ...p.fallback });
  for (const f of p.fallbacks ?? []) out.push(f);
  const seen = new Set<string>();
  return out.filter((m) => {
    const k = `${m.provider}:${m.modelId}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Parses GENIE_FALLBACKS ("google:model,groq:model"), at most 3 entries. */
export function parseFallbackList(
  raw: string | undefined,
): { provider: 'google' | 'groq'; modelId: string }[] {
  if (!raw?.trim()) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((entry) => {
      const m = /^(google|groq):([A-Za-z0-9._/-]{1,100})$/.exec(entry);
      if (!m) throw new Error(`GENIE_FALLBACKS entry must be "google:<model>" or "groq:<model>"`);
      return { provider: m[1] as 'google' | 'groq', modelId: m[2] as string };
    });
}

export type ProviderResolution =
  { ok: true; value: GenieProvider; skipped?: string[] } | { ok: false; reason: string };

export function resolveProvider(
  config: Pick<Config, 'GENIE_PROVIDER' | 'GENIE_MODEL'> &
    Partial<Pick<Config, 'GENIE_FALLBACK_MODEL' | 'GENIE_FALLBACKS'>>,
  env: NodeJS.ProcessEnv = process.env,
): ProviderResolution {
  const base = resolvePrimary(config, env);
  if (!base.ok) return base;
  const googleKey = env['GOOGLE_GENERATIVE_AI_API_KEY']?.trim();
  const groqKey = env['GROQ_API_KEY']?.trim();
  const fallbacks: ModelRef[] = [];
  const skipped: string[] = [];
  for (const f of parseFallbackList(config.GENIE_FALLBACKS)) {
    if (f.provider === 'google') {
      if (!googleKey) skipped.push(`google:${f.modelId} (no GOOGLE_GENERATIVE_AI_API_KEY)`);
      else
        fallbacks.push({
          provider: 'google',
          modelId: f.modelId,
          model: createGoogleGenerativeAI({ apiKey: googleKey })(f.modelId),
        });
    } else if (!groqKey) skipped.push(`groq:${f.modelId} (no GROQ_API_KEY)`);
    else
      fallbacks.push({
        provider: 'groq',
        modelId: f.modelId,
        model: createGroq({ apiKey: groqKey })(f.modelId),
      });
  }
  return {
    ok: true,
    value: { ...base.value, ...(fallbacks.length ? { fallbacks } : {}) },
    ...(skipped.length ? { skipped } : {}),
  };
}

function resolvePrimary(
  config: Pick<Config, 'GENIE_PROVIDER' | 'GENIE_MODEL'> &
    Partial<Pick<Config, 'GENIE_FALLBACK_MODEL'>>,
  env: NodeJS.ProcessEnv,
): ProviderResolution {
  const googleKey = env['GOOGLE_GENERATIVE_AI_API_KEY']?.trim();
  const groqKey = env['GROQ_API_KEY']?.trim();
  const choice = config.GENIE_PROVIDER ?? (googleKey ? 'google' : groqKey ? 'groq' : 'none');
  if (choice === 'none') {
    return {
      ok: false,
      reason:
        'No LLM provider is configured (set GOOGLE_GENERATIVE_AI_API_KEY, or GROQ_API_KEY with GENIE_MODEL).',
    };
  }
  if (choice === 'google') {
    if (!googleKey)
      return { ok: false, reason: 'GENIE_PROVIDER=google needs GOOGLE_GENERATIVE_AI_API_KEY.' };
    const modelId = config.GENIE_MODEL ?? DEFAULT_GOOGLE_MODEL;
    const google = createGoogleGenerativeAI({ apiKey: googleKey });
    const fb = config.GENIE_FALLBACK_MODEL;
    return {
      ok: true,
      value: {
        provider: 'google',
        modelId,
        model: google(modelId),
        ...(fb && fb !== modelId ? { fallback: { modelId: fb, model: google(fb) } } : {}),
      },
    };
  }
  if (!groqKey) return { ok: false, reason: 'GENIE_PROVIDER=groq needs GROQ_API_KEY.' };
  if (!config.GENIE_MODEL) return { ok: false, reason: 'GENIE_PROVIDER=groq needs GENIE_MODEL.' };
  const groq = createGroq({ apiKey: groqKey });
  const fb = config.GENIE_FALLBACK_MODEL;
  return {
    ok: true,
    value: {
      provider: 'groq',
      modelId: config.GENIE_MODEL,
      model: groq(config.GENIE_MODEL),
      ...(fb && fb !== config.GENIE_MODEL ? { fallback: { modelId: fb, model: groq(fb) } } : {}),
    },
  };
}

/**
 * Published paid list prices in USD per 1M tokens, used only for a clearly-labelled estimate.
 * Source: Gemini API pricing page (aistudio.google.com/docs/pricing), read 2026-12-24. The free
 * tier is billed $0; the estimate shows what the same traffic would cost on the paid tier.
 * Prices change on 2027-01-01 for the Flash models; both periods are listed.
 */
interface Price {
  inputPerM: number;
  outputPerM: number;
  from?: string;
}
const PRICES: Record<string, Price[]> = {
  'gemini-3.8-flash': [
    { inputPerM: 0.75, outputPerM: 3.75 },
    { inputPerM: 1.5, outputPerM: 7.5, from: '2027-01-01' },
  ],
  'gemini-3.6-flash': [
    { inputPerM: 0.75, outputPerM: 3.75 },
    { inputPerM: 1.5, outputPerM: 7.5, from: '2027-01-01' },
  ],
  'gemini-3.5-flash-lite': [{ inputPerM: 0.3, outputPerM: 2.5 }],
};

/**
 * Maps a provider failure to a stable, user-safe code. Rate limits (429) and overload (503) are
 * distinguished so the UI can say "try again in a minute"; the log detail carries the provider's
 * quota id and retry delay when it reports them (never request data or the key).
 */
export function classifyProviderError(
  error: unknown,
  now: Date = new Date(),
  provider: ProviderName = 'google',
): {
  code: 'RATE_LIMITED' | 'PROVIDER_BUSY' | 'PROVIDER_ERROR';
  message: string;
  detail: Record<string, unknown>;
  /** The provider's per-day quota is used up (not a per-minute burst limit). */
  daily: boolean;
} {
  const inner = innermost(error);
  const status = numberField(inner, 'statusCode');
  const text = inner instanceof Error ? inner.message : '';
  const body = stringField(inner, 'responseBody') ?? '';
  const detail: Record<string, unknown> = { status: status ?? null };
  const quota = /"quotaId":\s*"([^"]{1,120})"/.exec(body)?.[1];
  const value = /"quotaValue":\s*"?(\d{1,12})/.exec(body)?.[1];
  const retry = /"retryDelay":\s*"(\d{1,6})s"/.exec(body)?.[1];
  if (quota) detail['quota_id'] = quota;
  if (value) detail['quota_value'] = Number(value);
  if (retry) detail['retry_after_s'] = Number(retry);
  if (status === 429 || /exceeded your current quota|rate limit/i.test(text)) {
    // Gemini: quotaId "...PerDay..." or "requests per day". Groq: "on tokens per day (TPD)" /
    // "on requests per day (RPD)" (rolling windows, so no fixed reset time is claimed).
    const daily =
      /per ?day/i.test(quota ?? '') ||
      /(requests|tokens) per day|\((?:RPD|TPD)\)/i.test(`${body} ${text}`);
    return {
      code: 'RATE_LIMITED',
      message: daily
        ? provider === 'google' || provider === 'mock'
          ? dailyQuotaMessage(now)
          : ROLLING_QUOTA_MESSAGE
        : 'The AI provider is rate-limiting requests right now. Please try again in a minute.',
      detail,
      daily,
    };
  }
  if (status === 503 || /high demand|overloaded|unavailable/i.test(text)) {
    return {
      code: 'PROVIDER_BUSY',
      message: 'The AI model is overloaded right now. Please try again shortly.',
      detail,
      daily: false,
    };
  }
  return {
    code: 'PROVIDER_ERROR',
    message: 'The language model returned an error.',
    detail,
    daily: false,
  };
}

/** Daily limit of a provider whose window is rolling (Groq): no exact reset time is known. */
export const ROLLING_QUOTA_MESSAGE =
  "Genie's free AI quota is used up for now; please try again in about an hour. Meanwhile, Browse the menu manually, and your cart, checkout and order tracking all still work without Genie.";

/** User-facing text when the free daily model quota is used up (it resets at Pacific midnight). */
export function dailyQuotaMessage(now: Date): string {
  return quotaMessageUntil(nextPacificMidnight(now));
}

/** Same, for a known reset time (the earliest across the configured models). */
export function quotaMessageUntil(resetAt: Date): string {
  const reset = resetAt.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
  });
  return `Genie's free daily AI quota is used up; it resets at about ${reset} IST. Meanwhile, Browse the menu manually, and your cart, checkout and order tracking all still work without Genie.`;
}

/** The next midnight in US Pacific time, when Gemini free-tier daily quotas reset. */
export function nextPacificMidnight(now: Date): Date {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(now);
  const part = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const hourInLa = (d: Date) =>
    Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Los_Angeles',
        hour: 'numeric',
        hourCycle: 'h23',
      }).format(d),
    );
  for (const offset of [8, 7]) {
    const candidate = new Date(Date.UTC(part('year'), part('month') - 1, part('day') + 1, offset));
    if (hourInLa(candidate) === 0) return candidate;
  }
  return new Date(Date.UTC(part('year'), part('month') - 1, part('day') + 1, 8));
}

function innermost(error: unknown): unknown {
  let e: unknown = error;
  for (let i = 0; i < 4 && e && typeof e === 'object'; i++) {
    const next =
      (e as { lastError?: unknown; cause?: unknown }).lastError ?? (e as { cause?: unknown }).cause;
    if (!next || numberField(e, 'statusCode') !== undefined) break;
    e = next;
  }
  return e;
}
function numberField(o: unknown, k: string): number | undefined {
  const v = o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined;
  return typeof v === 'number' ? v : undefined;
}
function stringField(o: unknown, k: string): string | undefined {
  const v = o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined;
  return typeof v === 'string' ? v : undefined;
}

export function estimateCostUsd(
  modelId: string,
  inputTokens: number | null,
  outputTokens: number | null,
  at: Date,
): number | null {
  const periods = PRICES[modelId];
  if (!periods || inputTokens === null || outputTokens === null) return null;
  const day = at.toISOString().slice(0, 10);
  const price = [...periods].reverse().find((p) => !p.from || p.from <= day) ?? periods[0];
  if (!price) return null;
  const usd = (inputTokens * price.inputPerM + outputTokens * price.outputPerM) / 1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
