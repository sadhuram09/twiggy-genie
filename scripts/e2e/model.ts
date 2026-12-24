/**
 * Deterministic, rule-based language model for browser end-to-end tests ONLY.
 *
 * It is wired into the real production build by scripts/e2e/server.ts so Playwright can drive
 * the full stack (browser → Genie → /mcp → PostgreSQL) repeatably and without a provider key.
 * It decides tool calls from the user's words and the actual tool results, exactly like a
 * model would, so every price, dish id and order in the UI still comes from the server.
 * It is never used by the production entry point (src/server/main.ts).
 */
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';

type Msg = { role: string; content: unknown };
type Result = { tool: string; value: any };
type Action = { text: string } | { call: { name: string; args: Record<string, unknown> } };

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };

function lastUserText(prompt: Msg[]): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i]!;
    if (m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return (m.content as { type: string; text?: string }[])
        .filter((p) => p.type === 'text')
        .map((p) => p.text ?? '')
        .join(' ');
    }
  }
  return '';
}

/** Tool results produced since the last user message (this turn). */
function turnResults(prompt: Msg[]): Result[] {
  const out: Result[] = [];
  for (let i = prompt.length - 1; i >= 0 && prompt[i]!.role !== 'user'; i--) {
    const m = prompt[i]!;
    if (m.role !== 'tool' || !Array.isArray(m.content)) continue;
    for (const part of m.content as {
      type: string;
      toolName: string;
      output?: { value: unknown };
    }[]) {
      if (part.type !== 'tool-result') continue;
      const v = part.output?.value;
      out.unshift({ tool: part.toolName, value: typeof v === 'string' ? safeJson(v) : v });
    }
  }
  return out;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function systemText(prompt: Msg[]): string {
  return prompt
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n');
}

function firstCartDish(system: string): string | null {
  const line = system.split('\n').find((l) => /cart/i.test(l) && /\[D\d{4}\]/.test(l));
  return line ? (/\[(D\d{4})\]/.exec(line)?.[1] ?? null) : null;
}

function searchArgs(u: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const price = /(?:under|below|less than)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})/i.exec(u);
  if (price) args['max_price_inr'] = Number(price[1]);
  const q = u
    .toLowerCase()
    .replace(/(?:under|below|less than)\s*(?:₹|rs\.?|inr)?\s*\d+/g, ' ')
    .replace(
      /\b(please|add|put|it|to|my|cart|and|then|check ?out|find|me|something|suggest|a|an|the|some|for|i|want|show|order)\b/g,
      ' ',
    )
    .replace(/[^a-z ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (q) args['query'] = q.split(' ').slice(0, 4).join(' ');
  return args;
}

function firstDish(value: any): string | null {
  for (const r of value?.results ?? []) {
    for (const d of r?.matching_dishes ?? []) if (d?.compatible) return d.id as string;
  }
  return null;
}

export function decide(prompt: Msg[]): Action {
  const u = lastUserText(prompt).toLowerCase();
  const results = turnResults(prompt);
  const last = results.at(-1);
  const wantsAdd = /\b(add|put|order|get me)\b/.test(u);
  const wantsCheckout = /check ?out|preview/.test(u);

  if (!last) {
    if (/\b(track|where is my order|status)\b/.test(u))
      return { call: { name: 'track_order', args: {} } };
    if (/\bcancel\b/.test(u)) return { call: { name: 'track_order', args: {} } };
    const qty = /make it (\w+)|quantity (?:to )?(\w+)/.exec(u);
    if (qty) {
      const n = NUMBERS[qty[1] ?? qty[2] ?? ''] ?? Number(qty[1] ?? qty[2]);
      const dish = firstCartDish(systemText(prompt));
      if (dish && n > 0)
        return { call: { name: 'add_to_cart', args: { dish_id: dish, quantity: n, mode: 'set' } } };
      return { text: 'Which item should I change?' };
    }
    if (/\bremove\b/.test(u)) {
      const dish = firstCartDish(systemText(prompt));
      if (dish)
        return { call: { name: 'add_to_cart', args: { dish_id: dish, quantity: 0, mode: 'set' } } };
    }
    if (wantsCheckout && !wantsAdd) return { call: { name: 'preview_order', args: {} } };
    if (/^(hi|hello|hey)\b/.test(u)) return { text: 'Hello! What would you like to eat today?' };
    return { call: { name: 'search_restaurants', args: searchArgs(u) } };
  }

  const v = last.value;
  const failed = v && typeof v === 'object' && 'error' in v;
  switch (last.tool) {
    case 'search_restaurants': {
      const dish = firstDish(v);
      if (!dish)
        return {
          text: 'I could not find a matching dish for your profile. Try a different dish or a higher price.',
        };
      if (wantsAdd)
        return { call: { name: 'add_to_cart', args: { dish_id: dish, quantity: 1, mode: 'add' } } };
      return { text: 'Here are a few options that match your profile. Tell me which one to add.' };
    }
    case 'add_to_cart':
      if (failed)
        return { text: 'That change could not be made; the cart shows its current state.' };
      if (wantsCheckout) return { call: { name: 'preview_order', args: {} } };
      return { text: 'Done, your cart is updated.' };
    case 'preview_order':
      return {
        text: failed ? 'The order cannot be previewed yet.' : 'Here is your order preview.',
      };
    case 'track_order':
      if (/\bcancel\b/.test(u) && v?.order_id) {
        return { call: { name: 'cancel_order', args: { order_id: v.order_id } } };
      }
      return {
        text: failed
          ? 'You have no orders yet.'
          : `Your order is ${String(v?.status ?? 'being processed')}.`,
      };
    case 'cancel_order':
      return { text: 'Please confirm the cancellation.' };
    default:
      return { text: 'Done.' };
  }
}

export function createDeterministicModel(): MockLanguageModelV4 {
  let n = 0;
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      await Promise.resolve();
      const msgs = prompt as unknown as Msg[];
      const u = lastUserText(msgs).toLowerCase();
      if (u.includes('simulate rate limit')) {
        throw Object.assign(new Error('You exceeded your current quota'), { statusCode: 429 });
      }
      const action = decide(msgs);
      const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }];
      if ('text' in action) {
        const id = `t${++n}`;
        chunks.push({ type: 'text-start', id });
        for (const piece of action.text.match(/.{1,12}/gs) ?? [])
          chunks.push({ type: 'text-delta', id, delta: piece });
        chunks.push({ type: 'text-end', id });
      } else {
        chunks.push({
          type: 'tool-call',
          toolCallId: `call_${++n}`,
          toolName: action.call.name,
          input: JSON.stringify(action.call.args),
        });
      }
      chunks.push({
        type: 'finish',
        finishReason: { unified: 'text' in action ? 'stop' : 'tool-calls', raw: undefined },
        usage: {
          inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 20, text: 20, reasoning: 0 },
        },
      });
      return {
        stream: simulateReadableStream({ chunks: chunks as never[], chunkDelayInMs: 15 }),
      };
    },
  });
}
