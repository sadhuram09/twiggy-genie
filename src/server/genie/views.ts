import type { CartView, DishCard, PreviewView } from '../../shared/genie-events.js';
import type { RecentItem } from './state.js';

/**
 * Pure projections from MCP structured results to the UI event payloads and readable trace
 * summaries. Only whitelisted fields are copied, so nothing unexpected (and never a
 * confirmation id) reaches the browser.
 */

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {};
const arr = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const TOOL_LABELS: Record<string, string> = {
  search_restaurants: 'Searching restaurants',
  get_menu: 'Reading the menu',
  add_to_cart: 'Updating the cart',
  view_cart: 'Checking the cart',
  preview_order: 'Pricing the order',
  track_order: 'Tracking the order',
  cancel_order: 'Requesting cancellation',
  place_order: 'Placing the order',
};

function lines(v: unknown) {
  return arr(v).map((l) => ({
    dish_id: str(l['dish_id']),
    name: clip(str(l['name'])),
    quantity: num(l['quantity']),
    price_inr: num(l['unit_price_inr']),
    line_total_inr: num(l['line_total_inr']),
  }));
}

export function cartView(data: Rec): CartView | null {
  const cart = 'cart' in data && data['cart_version'] === undefined ? rec(data['cart']) : data;
  if (typeof cart['cart_version'] !== 'number') return null;
  const r = cart['restaurant'] ? rec(cart['restaurant']) : null;
  return {
    restaurant: r ? { id: str(r['id']), name: clip(str(r['name'])) } : null,
    lines: lines(cart['lines']),
    subtotal_inr: num(cart['subtotal_inr']),
    item_count: num(cart['item_count']),
    explicit_max_total_inr:
      typeof cart['explicit_max_total_inr'] === 'number' ? cart['explicit_max_total_inr'] : null,
    default_budget_inr:
      typeof cart['default_budget_inr'] === 'number' ? cart['default_budget_inr'] : null,
    warnings: arr(cart['warnings']).map((w) => clip(str(w['detail']), 200)),
    checkout_ready: cart['checkout_ready'] === true,
  };
}

export function cartVersionOf(data: Rec): number | null {
  const c = typeof data['cart_version'] === 'number' ? data : rec(data['cart']);
  return typeof c['cart_version'] === 'number' ? c['cart_version'] : null;
}

export function previewView(data: Rec): PreviewView {
  const r = rec(data['restaurant']);
  const d = rec(data['delivery']);
  return {
    restaurant: { id: str(r['id']), name: clip(str(r['name'])) },
    lines: lines(data['lines']),
    subtotal_inr: num(data['subtotal_inr']),
    delivery_fee_inr: num(data['delivery_fee_inr']),
    taxes_inr: num(data['taxes_inr']),
    total_inr: num(data['total_inr']),
    eta_minutes: Math.round(num(d['eta_minutes'])),
    eta_is_estimate: true,
    delivery_simulated: true,
    expires_at: typeof data['expires_at'] === 'string' ? data['expires_at'] : null,
  };
}

/** Dishes the user may refer to later ("the cheaper one"), from search or menu results. */
export function recentItems(tool: string, data: Rec): RecentItem[] {
  const out: RecentItem[] = [];
  if (tool === 'search_restaurants') {
    for (const result of arr(data['results'])) {
      const r = rec(result['restaurant']);
      for (const d of arr(result['matching_dishes']).slice(0, 3)) {
        if (d['compatible'] === false) continue;
        out.push({
          dish_id: str(d['id']),
          name: clip(str(d['name'])),
          price_inr: num(d['price_inr']),
          restaurant_id: str(r['id']),
          restaurant_name: clip(str(r['name'])),
        });
      }
    }
  } else if (tool === 'get_menu') {
    const r = rec(data['restaurant']);
    for (const d of arr(data['dishes']).slice(0, 12)) {
      if (d['compatible'] === false) continue;
      out.push({
        dish_id: str(d['id']),
        name: clip(str(d['name'])),
        price_inr: num(d['price_inr']),
        restaurant_id: str(r['id']),
        restaurant_name: clip(str(r['name'])),
      });
    }
  }
  return out.filter((i) => /^D[0-9]{4}$/.test(i.dish_id)).slice(0, 16);
}

const optNum = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Compatible dishes from a search or menu result, for recommendation cards (max 12). */
export function dishCards(tool: string, data: Rec): DishCard[] {
  const card = (r: Rec, d: Rec): DishCard => ({
    dish_id: str(d['id']),
    name: clip(str(d['name'])),
    restaurant: {
      id: str(r['id']),
      name: clip(str(r['name'])),
      cuisine: typeof r['cuisine'] === 'string' ? clip(r['cuisine'], 40) : null,
      rating: optNum(r['rating']),
      is_open: typeof r['is_open'] === 'boolean' ? r['is_open'] : null,
    },
    price_inr: num(d['price_inr']),
    rating: optNum(d['rating']),
    veg_type: str(d['veg_type'], 'unknown'),
    jain_friendly: d['jain_friendly'] === true,
    spice_level: optNum(d['spice_level']),
    recorded_allergens: (Array.isArray(d['recorded_allergens']) ? d['recorded_allergens'] : [])
      .filter((a): a is string => typeof a === 'string')
      .slice(0, 8),
    eta_minutes: optNum(d['eta_minutes']),
  });
  const out: DishCard[] = [];
  if (tool === 'search_restaurants') {
    for (const result of arr(data['results'])) {
      const r = rec(result['restaurant']);
      for (const d of arr(result['matching_dishes']).slice(0, 2)) {
        if (d['compatible'] === true) out.push(card(r, d));
      }
    }
  } else if (tool === 'get_menu') {
    const r = rec(data['restaurant']);
    for (const d of arr(data['dishes'])) if (d['compatible'] === true) out.push(card(r, d));
  }
  return out.filter((c) => /^D[0-9]{4}$/.test(c.dish_id) && c.price_inr > 0).slice(0, 12);
}

/** One readable line for the trace panel: counts and states only, never raw catalogue text. */
export function summarize(tool: string, data: Rec): string {
  switch (tool) {
    case 'search_restaurants': {
      const n = num(data['total_matching_restaurants'], arr(data['results']).length);
      return n === 0 ? 'No matching restaurants' : `${n} matching restaurant${n === 1 ? '' : 's'}`;
    }
    case 'get_menu': {
      const n = arr(data['dishes']).length;
      return `${n} dish${n === 1 ? '' : 'es'} listed`;
    }
    case 'add_to_cart': {
      const c = rec(data['change']);
      const cart = rec(data['cart']);
      return `${str(c['action'], 'updated')} ${str(c['dish_id'])}; cart ₹${num(cart['subtotal_inr'])}`;
    }
    case 'view_cart':
      return `${num(data['item_count'])} item(s), ₹${num(data['subtotal_inr'])}`;
    case 'preview_order':
      return data['status'] === 'ready'
        ? `Ready for confirmation: ₹${num(data['total_inr'])}`
        : `Needs approval: ₹${num(data['total_inr'])}`;
    case 'track_order':
      return `Status ${str(data['status'])}`;
    case 'cancel_order':
      return `Status ${str(rec(data['order'])['status'] ?? data['status'])}`;
    default:
      return 'Done';
  }
}

export function searchCount(data: Rec): number {
  return num(data['total_matching_restaurants'], arr(data['results']).length);
}
