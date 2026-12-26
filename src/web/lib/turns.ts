/**
 * Folds Genie stream events into renderable chat turns. Pure functions: the server is the
 * source of truth for every price, dish and order shown; nothing here invents data.
 */
import type { DishCard, GenieEvent, PreviewView, UsageView } from '../../shared/genie-events';

export interface ToolStep {
  call_id: string;
  tool: string;
  label: string;
  status: 'running' | 'done' | 'failed';
  args?: Record<string, unknown> | undefined;
  summary?: string;
  duration_ms?: number;
  code?: string;
  message?: string;
}

export type ActionCard =
  | { kind: 'preview'; action_id: string; preview: PreviewView }
  | {
      kind: 'approval';
      action_id: string;
      code: 'over_default_budget' | 'high_value_over_2000';
      message: string;
      total_inr: number;
      remaining: number;
    }
  | {
      kind: 'confirm';
      action_id: string;
      confirm: 'cancel_order' | 'replace_cart' | 'save_restrictions';
      message: string;
    }
  /** Restored from conversation state after a reload (amounts only). */
  | { kind: 'restored'; action_id: string; pendingKind: string; total_inr: number | null };

export interface PlacedOrder {
  order_id: string;
  status: string;
  total_inr: number;
  eta_minutes: number | null;
  replayed: boolean;
}

export interface Turn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolStep[];
  dishes: DishCard[];
  action: ActionCard | null;
  order: PlacedOrder | null;
  errors: { code: string; message: string; recoverable: boolean }[];
  usage: UsageView | null;
  streaming: boolean;
  /** Set for a user turn whose request failed before Genie took it (offers Retry). */
  failedToSend?: boolean;
  /** A user turn whose text was (partly) dictated; a retry sends it as voice again. */
  input?: 'text' | 'voice';
}

let seq = 0;
export const newId = (p: string) => `${p}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export function userTurn(text: string, input: 'text' | 'voice' = 'text'): Turn {
  return { ...emptyAssistant(), id: newId('u'), role: 'user', text, streaming: false, input };
}

export function emptyAssistant(): Turn {
  return {
    id: newId('a'),
    role: 'assistant',
    text: '',
    tools: [],
    dishes: [],
    action: null,
    order: null,
    errors: [],
    usage: null,
    streaming: true,
  };
}

export function applyEvent(t: Turn, e: GenieEvent): Turn {
  switch (e.type) {
    case 'text-delta':
      return { ...t, text: t.text + e.text };
    case 'tool-started':
      return {
        ...t,
        tools: [
          ...t.tools,
          { call_id: e.call_id, tool: e.tool, label: e.label, status: 'running', args: e.args },
        ],
      };
    case 'tool-completed':
      return {
        ...t,
        tools: upsert(t.tools, e.call_id, {
          call_id: e.call_id,
          tool: e.tool,
          label: e.label,
          status: 'done',
          summary: e.summary,
          duration_ms: e.duration_ms,
        }),
      };
    case 'tool-failed':
      return {
        ...t,
        tools: upsert(t.tools, e.call_id, {
          call_id: e.call_id,
          tool: e.tool,
          label: e.label,
          status: 'failed',
          code: e.code,
          message: e.message,
        }),
      };
    case 'dishes': {
      const seen = new Set(t.dishes.map((d) => d.dish_id));
      return { ...t, dishes: [...t.dishes, ...e.dishes.filter((d) => !seen.has(d.dish_id))] };
    }
    case 'preview':
      return { ...t, action: { kind: 'preview', action_id: e.action_id, preview: e.preview } };
    case 'approval-required':
      return {
        ...t,
        action: {
          kind: 'approval',
          action_id: e.action_id,
          code: e.challenge.code,
          message: e.challenge.message,
          total_inr: e.total_inr,
          remaining: e.remaining,
        },
      };
    case 'confirmation-required':
      return {
        ...t,
        action: { kind: 'confirm', action_id: e.action_id, confirm: e.kind, message: e.message },
      };
    case 'order-placed':
      return { ...t, order: { ...e.order } };
    case 'error':
      return {
        ...t,
        errors: [...t.errors, { code: e.code, message: e.message, recoverable: e.recoverable }],
      };
    case 'done':
      return { ...t, usage: e.usage, streaming: false };
    case 'turn-start':
    case 'cart-updated':
    case 'clarification':
    case 'order-updated':
    case 'state':
      return t;
  }
}

function upsert(list: ToolStep[], id: string, next: ToolStep): ToolStep[] {
  const i = list.findIndex((s) => s.call_id === id);
  if (i < 0) return [...list, next];
  const copy = list.slice();
  copy[i] = { ...copy[i], ...next, args: copy[i]!.args };
  return copy;
}

/** The action id that is still live after these events, or undefined if unchanged. */
export function liveActionAfter(events: GenieEvent[]): string | null | undefined {
  let out: string | null | undefined;
  for (const e of events) {
    if (
      e.type === 'preview' ||
      e.type === 'approval-required' ||
      e.type === 'confirmation-required'
    ) {
      out = e.action_id;
    } else if (
      e.type === 'state' &&
      !['awaiting_final_confirmation', 'additional_approval_required'].includes(e.phase)
    ) {
      out = out ?? null;
    } else if (e.type === 'order-placed') {
      out = null;
    }
  }
  return out;
}

export const TOOL_ICON: Record<string, string> = {
  search_restaurants: 'search',
  get_menu: 'menu',
  add_to_cart: 'cart',
  view_cart: 'cart',
  preview_order: 'receipt',
  place_order: 'check',
  track_order: 'pin',
  cancel_order: 'x',
};
