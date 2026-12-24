/**
 * Genie smoke test over real HTTP against a running server (no LLM required).
 *
 * With no provider configured it checks graceful degradation: status says so, a message gets a
 * GENIE_UNAVAILABLE error event and a done event, and nothing is ordered. With a provider it
 * sends one harmless message and checks the stream contract. Never prints tokens.
 *
 *   BASE_URL=http://127.0.0.1:3000 pnpm smoke:genie
 */
import type { GenieEvent } from '../../src/shared/genie-events.js';
import { GenieClient } from '../genie/client.js';

const BASE_URL = (process.env['BASE_URL'] ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
let step = 0;
function ok(message: string, extra: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ step: ++step, ok: true, message, ...extra }));
}
function fail(message: string, extra: Record<string, unknown> = {}): never {
  console.log(JSON.stringify({ step: step + 1, ok: false, message, ...extra }));
  process.exit(1);
}

async function main(): Promise<void> {
  const c = await GenieClient.evalUser(BASE_URL, {
    diet: 'veg',
    allergens: [],
    city: 'Bengaluru',
    budget: 500,
  });
  ok('evaluation user created');
  const status = await c.json('GET', '/api/genie/status');
  if (status.status !== 200) fail('status endpoint', { status: status.status });
  ok('status', status.body as Record<string, unknown>);
  const conv = await c.newConversation();
  ok('conversation created');
  const events: GenieEvent[] = [];
  for await (const e of c.send(conv, 'Hi, what can you do?')) events.push(e);
  const types = events.map((e) => e.type);
  if (types[0] !== 'turn-start' || types.at(-1) !== 'done') fail('stream framing', { types });
  if (!status.body.configured) {
    const err = events.find((e) => e.type === 'error');
    if (err?.type !== 'error' || err.code !== 'GENIE_UNAVAILABLE')
      fail('expected GENIE_UNAVAILABLE', { types });
    ok('degrades gracefully without a provider');
  } else {
    ok('model answered', { tool_calls: events.filter((e) => e.type === 'tool-started').length });
  }
  const restored = await c.json('GET', `/api/genie/conversations/${conv}`);
  if (restored.status !== 200 || restored.body.messages.length !== 2)
    fail('history restore', { status: restored.status });
  ok('history restored', { messages: restored.body.messages.length });
  const raw = JSON.stringify([events, restored.body]);
  if (/cnf_[A-Za-z0-9_-]{20,}|tg_[A-Za-z0-9_-]{20,}/.test(raw))
    fail('credential-like value in output');
  const orders = await c.json('GET', '/api/orders');
  if ((orders.body.orders ?? []).length !== 0) fail('unexpected order');
  ok('no order placed');
  const genieTok = await c.json(
    'POST',
    '/api/genie/conversations/00000000-0000-0000-0000-000000000000/actions/x',
    { decision: 'approve' },
  );
  if (genieTok.status !== 404)
    fail('unknown conversation should be 404', { status: genieTok.status });
  ok('unknown conversation is 404');
  console.log(JSON.stringify({ ok: true, steps: step }));
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : 'error'));
