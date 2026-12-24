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

export const DEFAULT_GOOGLE_MODEL = 'gemini-3.8-flash';

export interface GenieProvider {
  provider: 'google' | 'groq' | 'mock';
  modelId: string;
  model: LanguageModel;
}

export type ProviderResolution = { ok: true; value: GenieProvider } | { ok: false; reason: string };

export function resolveProvider(
  config: Pick<Config, 'GENIE_PROVIDER' | 'GENIE_MODEL'>,
  env: NodeJS.ProcessEnv = process.env,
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
    return { ok: true, value: { provider: 'google', modelId, model: google(modelId) } };
  }
  if (!groqKey) return { ok: false, reason: 'GENIE_PROVIDER=groq needs GROQ_API_KEY.' };
  if (!config.GENIE_MODEL) return { ok: false, reason: 'GENIE_PROVIDER=groq needs GENIE_MODEL.' };
  const groq = createGroq({ apiKey: groqKey });
  return {
    ok: true,
    value: { provider: 'groq', modelId: config.GENIE_MODEL, model: groq(config.GENIE_MODEL) },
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
};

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
