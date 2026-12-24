/**
 * Minimal developer interface for Genie (the real UI is M5).
 *
 *   pnpm genie:chat                       # new evaluation user (veg, Bengaluru, ₹500)
 *   GENIE_BASE=http://127.0.0.1:3000 GENIE_PROFILE='{"diet":"nonveg","allergens":["peanut"],"city":"Mumbai","budget":800}' pnpm genie:chat
 *
 * Type a message; "/approve" or "/decline" presses the on-screen button for the pending action;
 * "/new" starts a new conversation; "/quit" exits. The token is never printed.
 */
import { createInterface } from 'node:readline/promises';

import type { GenieEvent } from '../../src/shared/genie-events.js';
import { GenieClient } from './client.js';

const base = process.env['GENIE_BASE'] ?? 'http://127.0.0.1:3000';
const profile = JSON.parse(
  process.env['GENIE_PROFILE'] ?? '{"diet":"veg","allergens":[],"city":"Bengaluru","budget":500}',
) as Record<string, unknown>;

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
let pendingAction: string | null = null;

function render(e: GenieEvent): void {
  switch (e.type) {
    case 'text-delta':
      process.stdout.write(e.text);
      break;
    case 'tool-started':
      process.stdout.write(dim(`\n  · ${e.label}…`));
      break;
    case 'tool-completed':
      process.stdout.write(dim(` ${e.summary} (${e.duration_ms} ms)\n`));
      break;
    case 'tool-failed':
      process.stdout.write(dim(` failed: ${e.code}\n`));
      break;
    case 'preview':
      pendingAction = e.action_id;
      process.stdout.write(
        `\n  ┌ Preview: ${e.preview.restaurant.name}\n${e.preview.lines
          .map((l) => `  │ ${l.quantity}× ${l.name}  ₹${l.line_total_inr}`)
          .join(
            '\n',
          )}\n  └ Total ₹${e.preview.total_inr}, ETA ~${e.preview.eta_minutes} min (estimate). /approve or /decline\n`,
      );
      break;
    case 'approval-required':
      pendingAction = e.action_id;
      process.stdout.write(
        `\n  ! Approval needed: ${e.challenge.message} (total ₹${e.total_inr}). /approve or /decline\n`,
      );
      break;
    case 'confirmation-required':
      pendingAction = e.action_id;
      process.stdout.write(`\n  ? ${e.message} /approve or /decline\n`);
      break;
    case 'order-placed':
      pendingAction = null;
      process.stdout.write(
        `\n  ✓ Order ${e.order.order_id} placed (simulated), ₹${e.order.total_inr}\n`,
      );
      break;
    case 'error':
      process.stdout.write(`\n  ✗ ${e.code}: ${e.message}\n`);
      break;
    case 'done':
      process.stdout.write(
        dim(
          `\n  [${e.policy}] ${e.usage ? `${e.usage.model} in=${e.usage.input_tokens ?? '?'} out=${e.usage.output_tokens ?? '?'} tools=${e.usage.tool_calls} ${e.usage.total_ms} ms` : ''}\n`,
        ),
      );
      break;
    case 'dishes':
      process.stdout.write(
        dim(
          `\n${e.dishes.map((d) => `    ${d.dish_id} ${d.name} ₹${d.price_inr} (${d.restaurant.name})`).join('\n')}\n`,
        ),
      );
      break;
    case 'clarification':
    case 'cart-updated':
    case 'order-updated':
    case 'state':
    case 'turn-start':
      break;
  }
}

async function main(): Promise<void> {
  const client = await GenieClient.evalUser(base, profile);
  const status = await client.json('GET', '/api/genie/status');
  console.log(dim(`Genie at ${base}: ${JSON.stringify(status.body)}`));
  let conv = await client.newConversation();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const line = (await rl.question('\nyou> ')).trim();
    if (!line) continue;
    if (line === '/quit') break;
    if (line === '/new') {
      conv = await client.newConversation();
      pendingAction = null;
      continue;
    }
    if (line === '/approve' || line === '/decline') {
      if (!pendingAction) {
        console.log('Nothing is pending.');
        continue;
      }
      const id = pendingAction;
      pendingAction = null;
      for (const e of await client.decide(conv, id, line === '/approve' ? 'approve' : 'decline'))
        render(e);
      continue;
    }
    pendingAction = null;
    process.stdout.write('genie> ');
    for await (const e of client.send(conv, line)) render(e);
  }
  rl.close();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
