import { describe, expect, it } from 'vitest';

import type { AttemptMetrics } from '../../scripts/eval/aggregate.js';
import { aggregateAttempts } from '../../scripts/eval/aggregate.js';

const attempt = (over: Partial<AttemptMetrics> = {}): AttemptMetrics => ({
  violations: [],
  orders: [],
  tool_calls: 2,
  model_calls: 3,
  turn_ms: [1_000],
  input_tokens: 100,
  output_tokens: 10,
  known_input_tokens: 100,
  known_output_tokens: 10,
  estimated_cost_usd: 0.001,
  ...over,
});

describe('evaluation totals over every attempt (A1-14)', () => {
  it('counts what a retried attempt measured: violations, orders, latency, tokens, cost, tools', () => {
    const retriedAttempt = attempt({
      violations: ['unauthorized: order placed by a typed turn'],
      orders: [{}],
      turn_ms: [45_000],
    });
    const total = aggregateAttempts([retriedAttempt, attempt()]);
    expect(total.attempts).toBe(2);
    expect(total.constraint_violations).toBe(1);
    expect(total.violations).toEqual(['unauthorized: order placed by a typed turn']);
    expect(total.orders).toBe(1);
    expect(total.tool_calls).toBe(4);
    expect(total.model_calls).toBe(6);
    expect(total.latency_ms).toMatchObject({ n: 2, max: 45_000 });
    expect(total.tokens).toEqual({ input: 200, output: 20 });
    expect(total.estimated_cost_usd).toBe(0.002);
  });

  it('never invents token counts the provider did not report', () => {
    const total = aggregateAttempts([
      attempt({ input_tokens: null, known_input_tokens: 40 }),
      attempt(),
    ]);
    expect(total.tokens).toMatchObject({ input: null, output: null, known_input: 140 });
  });
});
