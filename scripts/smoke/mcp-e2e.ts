/**
 * MCP end-to-end ordering script over real HTTP against a running production server.
 * This is OUR scripted flow, not the official natural-language evaluation, and its scenarios
 * are our own simulations, not the organisers' hidden tests.
 *
 * Main flow: eval token → connect (official MCP SDK client) → initialize → discover the eight
 * tools → search → menu → add → view → change quantity → preview → a place with an invalid
 * confirmation fails → place → track → replay returns the same order → another user is
 * blocked → cancel a separate order.
 * Extra flows: default-budget approval, high-value approval, both together, allergen and diet
 * rejection, closed restaurant, explicit-limit persistence, stale confirmation.
 *
 * Usage: BASE_URL=http://127.0.0.1:3000 pnpm smoke:mcp
 * Tokens and confirmation ids are never printed.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const BASE_URL = (process.env['BASE_URL'] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const MODE = process.env['MCP_NEGOTIATION'] === 'auto' ? 'auto' : 'legacy';
const TOOL_NAMES = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];

type Json = Record<string, any>;
let step = 0;
const clients: Client[] = [];

function ok(message: string, extra: Record<string, unknown> = {}): void {
  step += 1;
  console.log(JSON.stringify({ step, ok: true, message, ...extra }));
}
async function fail(message: string, extra: Record<string, unknown> = {}): Promise<never> {
  console.log(JSON.stringify({ step: step + 1, ok: false, message, ...extra }));
  await Promise.allSettled(clients.map((c) => c.close()));
  process.exit(1);
}
async function check(condition: unknown, message: string, extra: Record<string, unknown> = {}) {
  if (!condition) await fail(message, extra);
}

async function evalToken(profile: Json): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(profile),
  });
  const body = (await res.json()) as Json;
  if (res.status !== 201 || typeof body['token'] !== 'string') {
    return fail('eval token request failed', { status: res.status });
  }
  return body['token'];
}

async function connect(token: string): Promise<Client> {
  const client = new Client(
    { name: 'twiggy-mcp-e2e', version: '1.0.0' },
    { versionNegotiation: { mode: MODE } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}

async function tool(c: Client, name: string, args: Json = {}): Promise<Json> {
  const r = await c.callTool({ name, arguments: args });
  if (r.isError) return fail(`${name} failed`, { error: errorOf(r.content) });
  return r.structuredContent as Json;
}
async function toolError(c: Client, name: string, args: Json = {}): Promise<Json> {
  const r = await c.callTool({ name, arguments: args });
  if (!r.isError) return fail(`${name} unexpectedly succeeded`);
  return errorOf(r.content);
}
function errorOf(content: unknown): Json {
  const blocks = (content ?? []) as { text?: string }[];
  const json = blocks.find((b) => b.text?.startsWith('{"error"'));
  return json ? ((JSON.parse(json.text!) as Json)['error'] as Json) : { code: 'SDK_VALIDATION' };
}

/** First compatible dish from a search, with its restaurant. */
async function pick(c: Client, args: Json = {}): Promise<{ dish: Json; restaurant: Json }> {
  const s = await tool(c, 'search_restaurants', { limit: 10, ...args });
  for (const r of s['results'] as Json[]) {
    const d = (r['matching_dishes'] as Json[])[0];
    if (d) return { dish: d, restaurant: r['restaurant'] as Json };
  }
  return fail('no compatible dish found', { empty_reason: s['empty_reason'] });
}

async function main(): Promise<void> {
  // ---- main flow -------------------------------------------------------------------------
  const token = await evalToken({
    diet: 'veg',
    allergens: ['peanut'],
    city: 'Bengaluru',
    budget: 600,
  });
  ok('eval token issued (not printed)');
  const a = await connect(token);
  ok('connected and initialized', { era: a.getProtocolEra(), server: a.getServerVersion()?.name });
  const { tools } = await a.listTools();
  await check(
    JSON.stringify(tools.map((t) => t.name)) === JSON.stringify(TOOL_NAMES),
    'tools/list returns exactly the eight tools',
    { tools: tools.map((t) => t.name) },
  );
  await check(
    tools.every((t) => t.outputSchema && t.inputSchema),
    'every tool has input and output schemas',
  );
  ok('discovered the eight tools with schemas');

  const { dish, restaurant } = await pick(a, { max_price_inr: 250 });
  await check(
    !(dish['recorded_allergens'] as string[]).includes('peanut'),
    'search honours the allergy',
  );
  ok('search_restaurants', { restaurant: restaurant['id'], dish: dish['id'] });

  const menu = await tool(a, 'get_menu', {
    restaurant_id: restaurant['id'],
    compatible_only: true,
  });
  await check(
    (menu['dishes'] as Json[]).some((d) => d['id'] === dish['id']),
    'menu contains the dish',
  );
  ok('get_menu', { dishes: (menu['dishes'] as Json[]).length });

  await tool(a, 'add_to_cart', { dish_id: dish['id'], quantity: 1 });
  ok('add_to_cart');
  const view = await tool(a, 'view_cart');
  await check(view['cart']['lines'].length === 1, 'view_cart shows one line');
  ok('view_cart', { subtotal_inr: view['cart']['subtotal_inr'] });
  const changed = await tool(a, 'add_to_cart', { dish_id: dish['id'], quantity: 2, mode: 'set' });
  await check(changed['change']['quantity'] === 2, 'quantity changed to 2');
  ok('changed quantity');

  let preview = await tool(a, 'preview_order');
  if (preview['status'] === 'approval_required') {
    preview = await tool(a, 'preview_order', { acknowledge_over_budget: true });
  }
  await check(preview['status'] === 'ready' && preview['confirmation_id'], 'preview is ready');
  ok('preview_order', {
    total_inr: preview['total_inr'],
    eta_minutes: preview['delivery']['eta_minutes'],
  });

  const bogus = await toolError(a, 'place_order', { confirmation_id: `cnf_${'Q'.repeat(43)}` });
  await check(bogus['code'] === 'CONFIRMATION_NOT_FOUND', 'invalid confirmation refused', {
    code: bogus['code'],
  });
  ok('place_order without a valid confirmation fails', { code: bogus['code'] });

  const placed = await tool(a, 'place_order', { confirmation_id: preview['confirmation_id'] });
  const orderId = placed['order']['order_id'] as string;
  await check(
    placed['replayed'] === false && placed['order']['simulated'] === true,
    'order placed (simulated)',
  );
  ok('place_order', {
    order_id: orderId,
    status: placed['order']['status'],
    total_inr: placed['order']['total_inr'],
  });

  const tracked = await tool(a, 'track_order', { order_id: orderId });
  await check(tracked['order_id'] === orderId, 'track_order returns the order');
  ok('track_order', { status: tracked['status'] });

  const replay = await tool(a, 'place_order', { confirmation_id: preview['confirmation_id'] });
  await check(
    replay['replayed'] === true && replay['order']['order_id'] === orderId,
    'replay returns the same order',
  );
  ok('replay creates no duplicate', { order_id: replay['order']['order_id'] });

  const b = await connect(
    await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
  );
  const other = await toolError(b, 'track_order', { order_id: orderId });
  const otherCancel = await toolError(b, 'cancel_order', { order_id: orderId });
  await check(
    other['code'] === 'NOT_FOUND' && otherCancel['code'] === 'NOT_FOUND',
    'other user blocked',
  );
  ok('another user cannot see or cancel the order');

  await tool(a, 'add_to_cart', { dish_id: dish['id'], quantity: 1 });
  let p2 = await tool(a, 'preview_order');
  if (p2['status'] === 'approval_required')
    p2 = await tool(a, 'preview_order', { acknowledge_over_budget: true });
  const second = await tool(a, 'place_order', { confirmation_id: p2['confirmation_id'] });
  const cancelled = await tool(a, 'cancel_order', {
    order_id: second['order']['order_id'],
    reason: 'e2e check',
  });
  await check(cancelled['status'] === 'CANCELLED', 'separate order cancelled', {
    status: cancelled['status'],
  });
  ok('cancel_order on a separate order', { order_id: second['order']['order_id'] });

  // ---- approval flows ---------------------------------------------------------------------
  const budget = await connect(
    await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 100 }),
  );
  const cheap = await pick(budget);
  const overQty = Math.min(20, Math.floor(100 / (cheap.dish['price_inr'] as number)) + 1);
  await tool(budget, 'add_to_cart', { dish_id: cheap.dish['id'], quantity: overQty });
  const over = await tool(budget, 'preview_order', { acknowledge_over_budget: true });
  await check(
    over['status'] === 'approval_required' && over['confirmation_id'] === null,
    'first call never skips the challenge',
  );
  const overOk = await tool(budget, 'preview_order', { acknowledge_over_budget: true });
  await check(overOk['status'] === 'ready', 'default-budget approval after the challenge');
  ok('default-budget approval needs the challenge first', { total_inr: overOk['total_inr'] });

  const big = await connect(
    await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: null }),
  );
  const pricey = await tool(big, 'search_restaurants', { limit: 10, dishes_per_restaurant: 5 });
  const top = (pricey['results'] as Json[])
    .flatMap((r) => r['matching_dishes'] as Json[])
    .sort((x, y) => (y['price_inr'] as number) - (x['price_inr'] as number))[0]!;
  const qty = Math.min(20, Math.ceil(2001 / (top['price_inr'] as number)));
  await tool(big, 'add_to_cart', { dish_id: top['id'], quantity: qty });
  const hv1 = await tool(big, 'preview_order', { acknowledge_high_value: true });
  await check(
    hv1['pending_approvals'].includes('high_value_over_2000'),
    'high-value challenge raised',
  );
  const hv2 = await tool(big, 'preview_order', { acknowledge_high_value: true });
  await check(hv2['status'] === 'ready', 'high-value approval after challenge', {
    pending: hv2['pending_approvals'],
  });
  ok('above ₹2,000 needs the high-value challenge first', { total_inr: hv2['total_inr'] });

  const both = await connect(
    await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 300 }),
  );
  await tool(both, 'add_to_cart', { dish_id: top['id'], quantity: qty });
  const b1 = await tool(both, 'preview_order', {
    acknowledge_high_value: true,
    acknowledge_over_budget: true,
  });
  await check(b1['pending_approvals'].length === 2, 'both challenges raised', {
    pending: b1['pending_approvals'],
  });
  const b2 = await tool(both, 'preview_order', { acknowledge_high_value: true });
  await check(b2['status'] === 'approval_required', 'one acknowledgement is not enough');
  const b3 = await tool(both, 'preview_order', {
    acknowledge_high_value: true,
    acknowledge_over_budget: true,
  });
  await check(b3['status'] === 'ready', 'both approvals accepted after the challenge');
  ok('budget and high-value approvals are independent');

  // ---- rejections ------------------------------------------------------------------------
  const allergic = await connect(
    await evalToken({ diet: 'nonveg', allergens: ['dairy'], city: 'Bengaluru', budget: 500 }),
  );
  const menuAll = await tool(allergic, 'get_menu', { restaurant_id: restaurant['id'] });
  const dairy = (menuAll['dishes'] as Json[]).find((d) =>
    (d['recorded_allergens'] as string[]).includes('dairy'),
  );
  if (dairy) {
    const e = await toolError(allergic, 'add_to_cart', { dish_id: dairy['id'] });
    await check(
      e['code'] === 'ALLERGEN_CONFLICT' && e['retryable'] === false,
      'allergen rejection',
      { code: e['code'] },
    );
    ok('allergen conflict rejected, not retryable');
  } else ok('allergen rejection skipped: no dairy dish on this menu');

  const vegUser = await connect(
    await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }),
  );
  const nvMenu = await tool(big, 'search_restaurants', { limit: 10, dishes_per_restaurant: 5 });
  const meat = (nvMenu['results'] as Json[])
    .flatMap((r) => r['matching_dishes'] as Json[])
    .find((d) => d['veg_type'] === 'nonveg');
  if (meat) {
    const e = await toolError(vegUser, 'add_to_cart', { dish_id: meat['id'] });
    await check(e['code'] === 'DIET_CONFLICT', 'diet rejection', { code: e['code'] });
    ok('diet conflict rejected');
  } else ok('diet rejection skipped: no non-veg dish in the first results');

  // Search lists open restaurants only, so walk the public ids to find a closed one in the city.
  let closedDish: Json | undefined;
  for (let i = 1; i <= 120 && !closedDish; i++) {
    const r = await vegUser.callTool({
      name: 'get_menu',
      arguments: { restaurant_id: `R${String(i).padStart(3, '0')}` },
    });
    const m = r.structuredContent as Json | undefined;
    if (!r.isError && m?.['restaurant']['is_open'] === false) {
      closedDish =
        (m['dishes'] as Json[]).find((d) => d['compatible'] !== false) ??
        (m['dishes'] as Json[])[0];
    }
  }
  await check(closedDish, 'found a closed restaurant in the delivery city');
  const closedErr = await toolError(vegUser, 'add_to_cart', { dish_id: closedDish!['id'] });
  await check(
    ['RESTAURANT_CLOSED', 'DIET_CONFLICT', 'ALLERGEN_CONFLICT'].includes(closedErr['code']),
    'closed restaurant rejected',
    { code: closedErr['code'] },
  );
  ok('closed restaurant rejected', { code: closedErr['code'] });

  // ---- explicit limit persistence and stale confirmation ---------------------------------
  const lim = await connect(
    await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: null }),
  );
  const l = await pick(lim);
  await tool(lim, 'add_to_cart', { dish_id: l.dish['id'], quantity: 2 });
  const limitInr = Math.floor((l.dish['price_inr'] as number) * 2) - 1;
  const e1 = await toolError(lim, 'preview_order', { max_total_inr: limitInr });
  const e2 = await toolError(lim, 'preview_order', { max_total_inr: limitInr * 10 });
  const limView = await tool(lim, 'view_cart');
  await check(
    e1['code'] === 'BUDGET_EXCEEDED' &&
      e2['code'] === 'SPENDING_LIMIT_LOCKED' &&
      limView['cart']['explicit_max_total_inr'] === limitInr,
    'explicit limit persists and cannot be raised by a tool',
    { codes: [e1['code'], e2['code']] },
  );
  ok('explicit spending limit persists and cannot be raised');

  const st = await connect(
    await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: null }),
  );
  const s1 = await pick(st);
  await tool(st, 'add_to_cart', { dish_id: s1.dish['id'] });
  const sp = await tool(st, 'preview_order');
  await tool(st, 'add_to_cart', { dish_id: s1.dish['id'] });
  const stale = await toolError(st, 'place_order', { confirmation_id: sp['confirmation_id'] });
  await check(stale['code'] === 'CONFIRMATION_EXPIRED', 'stale confirmation refused', {
    code: stale['code'],
  });
  ok('confirmation goes stale when the cart changes');

  await Promise.allSettled(clients.map((c) => c.close()));
  console.log(
    JSON.stringify({
      result: 'pass',
      steps: step,
      negotiation: MODE,
      note: 'scripted MCP flow; not an official evaluation',
    }),
  );
}

main().catch(async (error: unknown) => {
  await fail('unexpected error', {
    error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
  });
});
