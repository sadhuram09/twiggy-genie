/**
 * Backend end-to-end smoke test over real HTTP against a running server and its database.
 * NOT the official natural-language evaluation; it exercises the commerce path once:
 *
 *   eval token → auth → search → menu → add to cart → view cart → preview (+ any legitimate
 *   approval) → place → track → lifecycle to DELIVERED → cross-user isolation → replay.
 *
 * Usage: BASE_URL=http://127.0.0.1:3000 pnpm smoke:backend
 * Start the server with a small SIM_TIME_SCALE (e.g. 0.01) so the simulated delivery finishes
 * within LIFECYCLE_TIMEOUT_S. Secrets (tokens, confirmation ids) are never printed.
 */
const BASE_URL = (process.env['BASE_URL'] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const LIFECYCLE_TIMEOUT_S = Number(process.env['LIFECYCLE_TIMEOUT_S'] ?? 120);

type Json = Record<string, any>;

let step = 0;
function ok(message: string, extra: Record<string, unknown> = {}): void {
  step += 1;
  console.log(JSON.stringify({ step, ok: true, message, ...extra }));
}
function fail(message: string, extra: Record<string, unknown> = {}): never {
  console.log(JSON.stringify({ step: step + 1, ok: false, message, ...extra }));
  process.exit(1);
}
function check(
  condition: unknown,
  message: string,
  extra: Record<string, unknown> = {},
): asserts condition {
  if (!condition) fail(message, extra);
}

async function api(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    fail(`non-JSON response from ${method} ${path}`, { status: res.status });
  }
  return { status: res.status, json };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const ready = await api('GET', '/readyz');
  check(ready.status === 200, 'server is ready (database and catalogue)', { status: ready.status });
  ok('server ready');

  // 1. Fresh evaluation user (official contract).
  const created = await api('POST', '/api/eval/token', undefined, {
    diet: 'veg',
    allergens: ['peanut'],
    city: 'Bengaluru',
    budget: 500,
  });
  check(
    created.status === 201 && Object.keys(created.json).join() === 'token',
    'eval token contract',
    { status: created.status },
  );
  const token = created.json['token'] as string;
  ok('created evaluation user');

  // 2. Authenticate with the bearer token.
  const me = await api('GET', '/api/me', token);
  check(
    me.status === 200 && me.json['profile']?.city === 'Bengaluru',
    'bearer token authenticates',
    { status: me.status },
  );
  ok('authenticated', {
    diet: me.json['profile'].diet,
    address_basis: me.json['profile'].delivery.address_basis,
  });

  // 3. Search for compatible food.
  const search = await api('POST', '/api/search', token, { max_price_inr: 300, sort: 'rating' });
  check(search.status === 200 && search.json['results']?.length > 0, 'search returns results', {
    status: search.status,
  });
  const first = search.json['results'][0];
  const dish = first.matching_dishes[0];
  check(
    dish.compatible === true && !dish.recorded_allergens.includes('peanut'),
    'search result is compatible',
  );
  ok('searched', { restaurant: first.restaurant.id, dish: dish.id, price_inr: dish.price_inr });

  // 4. Menu.
  const menu = await api('GET', `/api/restaurants/${first.restaurant.id}/menu`, token);
  check(menu.status === 200, 'menu loads', { status: menu.status });
  check(!('description' in menu.json['restaurant']), 'menu omits restaurant descriptions');
  check(
    menu.json['dishes'].some((d: Json) => d['id'] === dish.id && d['compatible'] === true),
    'dish on menu',
  );
  ok('menu retrieved', menu.json['counts']);

  // 5–6. Cart.
  const add = await api('POST', '/api/cart/items', token, { dish_id: dish.id, quantity: 1 });
  check(add.status === 200 && add.json['change']?.action === 'added', 'dish added', {
    status: add.status,
  });
  const cart = await api('GET', '/api/cart', token);
  check(
    cart.json['cart']?.lines?.length === 1 && cart.json['cart'].checkout_ready === true,
    'cart has the line',
  );
  ok('cart ready', {
    subtotal_inr: cart.json['cart'].subtotal_inr,
    version: cart.json['cart'].cart_version,
  });

  // 7–8. Preview; satisfy any legitimate approval challenge (the smoke user approves).
  let preview = await api('POST', '/api/checkout/preview', token, {});
  check(preview.status === 200, 'preview succeeds', {
    status: preview.status,
    code: preview.json['error']?.code,
  });
  if (preview.json['status'] === 'approval_required') {
    const pending: string[] = preview.json['pending_approvals'];
    preview = await api('POST', '/api/checkout/preview', token, {
      acknowledge_over_budget: pending.includes('over_default_budget'),
      acknowledge_high_value: pending.includes('high_value_over_2000'),
    });
    ok('approval challenge satisfied', { approvals: pending });
  }
  check(
    preview.json['status'] === 'ready' && typeof preview.json['confirmation_id'] === 'string',
    'preview ready',
  );
  const confirmationId: string = preview.json['confirmation_id'];
  ok('previewed', {
    total_inr: preview.json['total_inr'],
    eta_minutes: preview.json['delivery'].eta_minutes,
  });

  // 9. Place.
  const placed = await api('POST', '/api/orders', token, { confirmation_id: confirmationId });
  check(placed.status === 201 && placed.json['replayed'] === false, 'order placed', {
    status: placed.status,
    code: placed.json['error']?.code,
  });
  const orderId = placed.json['order'].order_id as string;
  check(
    placed.json['order'].total_inr === preview.json['total_inr'],
    'placed total equals preview total',
  );
  ok('order placed', { order_id: orderId, status: placed.json['order'].status });

  // 10–11. Track through the simulated lifecycle.
  const expected = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
  const deadline = Date.now() + LIFECYCLE_TIMEOUT_S * 1000;
  let last: Json;
  const seen = new Set<string>();
  for (;;) {
    const t = await api('GET', `/api/orders/${orderId}/track`, token);
    check(t.status === 200 && t.json['simulated'] === true, 'tracking works', { status: t.status });
    last = t.json;
    seen.add(last['status'] as string);
    if (last['status'] === 'DELIVERED' || Date.now() > deadline) break;
    await sleep(1000);
  }
  const history = (last['status_history'] as Json[]).map((e) => e['status'] as string);
  check(last['status'] === 'DELIVERED', 'order reached DELIVERED in time', {
    status: last['status'],
    history,
  });
  check(
    JSON.stringify(history) === JSON.stringify(expected),
    'lifecycle history is complete and ordered',
    { history },
  );
  ok('lifecycle verified', { history, observed: [...seen] });

  // 12. Another user cannot see or cancel the order.
  const other = await api('POST', '/api/eval/token', undefined, {
    diet: 'nonveg',
    allergens: [],
    city: 'Bengaluru',
    budget: 500,
  });
  const otherToken = other.json['token'] as string;
  for (const [m, p] of [
    ['GET', `/api/orders/${orderId}`],
    ['GET', `/api/orders/${orderId}/track`],
    ['POST', `/api/orders/${orderId}/cancel`],
  ] as const) {
    const r = await api(m, p, otherToken, m === 'POST' ? {} : undefined);
    check(r.status === 404, `other user gets 404 for ${m} ${p.replace(orderId, ':id')}`, {
      status: r.status,
    });
  }
  const stolen = await api('POST', '/api/orders', otherToken, { confirmation_id: confirmationId });
  check(stolen.status === 404, 'other user cannot use the confirmation', { status: stolen.status });
  ok('cross-user isolation verified');

  // 13. Replay cannot create a second order.
  const replay = await api('POST', '/api/orders', token, { confirmation_id: confirmationId });
  check(
    replay.status === 200 &&
      replay.json['replayed'] === true &&
      replay.json['order'].order_id === orderId,
    'replay returns the original order',
  );
  const list = await api('GET', '/api/orders', token);
  check(list.json['orders']?.length === 1, 'exactly one order exists', {
    count: list.json['orders']?.length,
  });
  ok('idempotent replay verified');

  console.log(
    JSON.stringify({
      result: 'PASS',
      steps: step,
      note: 'backend smoke test; not an official evaluation',
    }),
  );
}

main().catch((error: unknown) =>
  fail('unexpected error', { error: error instanceof Error ? error.message : String(error) }),
);
