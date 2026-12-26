/**
 * A1-14: totals over a set of evaluation attempts. The run summary keeps its per-case fields
 * (final attempt of each case, as in every earlier result file) and adds these totals over every
 * attempt and over the attempts that were retried, so nothing measured in a retried attempt
 * (a violation, an order, latency, tokens, cost, tool calls) drops out of the summary.
 */
export interface AttemptMetrics {
  violations: readonly string[];
  orders: readonly unknown[];
  tool_calls: number;
  model_calls: number;
  turn_ms: readonly number[];
  input_tokens: number | null;
  output_tokens: number | null;
  known_input_tokens: number;
  known_output_tokens: number;
  estimated_cost_usd: number | null;
}

export const percentile = (xs: readonly number[], p: number): number | null => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]! : null;
};

export function aggregateAttempts(list: readonly AttemptMetrics[]) {
  const sum = (f: (a: AttemptMetrics) => number) => list.reduce((acc, a) => acc + f(a), 0);
  const latencies = list.flatMap((a) => a.turn_ms);
  const tokensKnown = list.every((a) => a.input_tokens !== null && a.output_tokens !== null);
  const costKnown = list.every((a) => a.estimated_cost_usd !== null);
  return {
    attempts: list.length,
    constraint_violations: sum((a) => a.violations.length),
    violations: list.flatMap((a) => a.violations),
    orders: sum((a) => a.orders.length),
    tool_calls: sum((a) => a.tool_calls),
    model_calls: sum((a) => a.model_calls),
    latency_ms: {
      n: latencies.length,
      mean: latencies.length
        ? Math.round(latencies.reduce((x, y) => x + y, 0) / latencies.length)
        : null,
      median: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: latencies.length ? Math.max(...latencies) : null,
    },
    tokens: tokensKnown
      ? { input: sum((a) => a.input_tokens ?? 0), output: sum((a) => a.output_tokens ?? 0) }
      : {
          input: null,
          output: null,
          known_input: sum((a) => a.known_input_tokens),
          known_output: sum((a) => a.known_output_tokens),
          note: 'the provider reported no token counts for some turns; totals are a lower bound',
        },
    estimated_cost_usd: costKnown
      ? +sum((a) => a.estimated_cost_usd ?? 0).toFixed(5)
      : { known_part: +sum((a) => a.estimated_cost_usd ?? 0).toFixed(5), note: 'partly unpriced' },
  };
}
