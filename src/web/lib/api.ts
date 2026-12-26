/**
 * Browser API client. Authentication is the httpOnly session cookie set by /api/auth/*; no
 * token is ever stored in JavaScript. Every request sends JSON with Content-Type
 * application/json (the server's CSRF rule for cookie requests) and same-origin credentials.
 */
import type { GenieEvent } from '../../shared/genie-events';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

let onUnauthenticated: (() => void) | null = null;
/** Called once when an authenticated request comes back 401 (expired or revoked session). */
export function setUnauthenticatedHandler(fn: (() => void) | null): void {
  onUnauthenticated = fn;
}

export async function api<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  opts: { signal?: AbortSignal; quiet401?: boolean } = {},
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: method === 'GET' ? null : JSON.stringify(body ?? {}),
      signal: opts.signal ?? null,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError(
      0,
      'NETWORK',
      'Could not reach Twiggy. Check your connection and try again.',
    );
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)
      ?.error;
    if (res.status === 401 && !opts.quiet401) onUnauthenticated?.();
    throw new ApiError(
      res.status,
      err?.code ?? `HTTP_${res.status}`,
      err?.message ??
        (res.status >= 500 ? 'The server is unavailable right now.' : 'Request failed'),
      err?.details,
    );
  }
  return json as T;
}

/**
 * POST a Genie message and yield its typed events as they stream (SSE over fetch, so the
 * request can carry a JSON body and be aborted by the Stop button).
 */
export async function* streamMessage(
  conversationId: string,
  message: string,
  signal: AbortSignal,
  /** 'voice' when any of the text was dictated: the server then never treats it as approval. */
  input: 'text' | 'voice' = 'text',
): AsyncGenerator<GenieEvent> {
  let res: Response;
  try {
    res = await fetch(`/api/genie/conversations/${conversationId}/messages`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ message, input }),
      signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') return;
    throw new ApiError(
      0,
      'NETWORK',
      'Could not reach Twiggy. Check your connection and try again.',
    );
  }
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    if (res.status === 401) onUnauthenticated?.();
    throw new ApiError(
      res.status,
      body?.error?.code ?? `HTTP_${res.status}`,
      body?.error?.message ?? 'Genie could not take this message.',
    );
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const data = block
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        try {
          yield JSON.parse(data) as GenieEvent;
        } catch {
          /* ignore a malformed frame */
        }
      }
    }
  } catch (error) {
    if ((error as Error).name === 'AbortError') return;
    throw new ApiError(
      0,
      'STREAM_INTERRUPTED',
      'The connection dropped while Genie was answering.',
    );
  }
}

// ─── DTOs (as returned by the server) ──────────────────────────────────────────────────

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export const CITIES = ['Bengaluru', 'Chennai', 'Delhi', 'Hyderabad', 'Mumbai', 'Pune'] as const;
export const DIETS: { id: Diet; label: string }[] = [
  { id: 'veg', label: 'Vegetarian' },
  { id: 'jain', label: 'Jain' },
  { id: 'eggetarian', label: 'Eggetarian' },
  { id: 'nonveg', label: 'Non-vegetarian' },
];
export const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'egg', 'gluten', 'soy', 'shellfish'];

export interface User {
  id: string;
  email: string | null;
}
export interface Address {
  id: string;
  label: string;
  line1: string;
  city: string;
  lat: number | null;
  lng: number | null;
  is_default: boolean;
  simulated: boolean;
}
export interface Profile {
  diet: Diet;
  city: string;
  allergens: string[];
  recorded_allergen_tokens: string[];
  unverifiable_allergens: string[];
  default_budget_inr: number | null;
  use_order_history: boolean;
  version: number;
  delivery: { address_basis: string; address_label: string; simulated: boolean };
  addresses: Address[];
}
export interface Reason {
  code: string;
  detail: string;
}
export interface CartLine {
  dish_id: string;
  name: string;
  unit_price_inr: number;
  quantity: number;
  line_total_inr: number;
  veg_type: string;
  recorded_allergens: string[];
  compatible: boolean;
  issues: Reason[];
}
export interface Cart {
  cart_version: number;
  restaurant: { id: string; name: string; is_open: boolean } | null;
  lines: CartLine[];
  item_count: number;
  subtotal_inr: number;
  default_budget_inr: number | null;
  within_default_budget: boolean | null;
  explicit_max_total_inr: number | null;
  within_explicit_limit: boolean | null;
  eta_minutes: number | null;
  warnings: Reason[];
  checkout_ready: boolean;
}
export interface ConversationSummary {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}
export interface StoredMessage {
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  created_at: string;
}
export interface ConversationDetail {
  conversation: ConversationSummary;
  state: {
    phase: string;
    limit_inr: number | null;
    last_order_id: string | null;
    pending: { action_id: string; kind: string; total_inr: number | null } | null;
  };
  messages: StoredMessage[];
}
export type OrderStatus =
  'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
export interface OrderSummary {
  order_id: string;
  status: OrderStatus;
  placed_at: string;
  restaurant: { id: string; name: string };
  total_inr: number;
  item_count: number;
}
export interface Track {
  order_id: string;
  status: OrderStatus;
  status_history: { status: OrderStatus; at: string }[];
  estimated_delivery_at: string | null;
  eta_minutes_remaining: number | null;
  cancellable: boolean;
  restaurant: { id: string; name: string };
  total_inr: number;
  time_scale: number;
  simulated: true;
}
export interface OrderDetail extends Track {
  placed_at: string;
  lines: {
    dish_id: string;
    name: string;
    quantity: number;
    unit_price_inr: number;
    line_total_inr: number;
    veg_type: string;
    recorded_allergens: string[];
  }[];
  subtotal_inr: number;
  delivery_fee_inr: number;
  taxes_inr: number;
  approvals: string[];
  delivery_address_label: string;
  eta_minutes: number;
  cancelled_at: string | null;
}
export interface TokenInfo {
  id: string;
  kind: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
}
