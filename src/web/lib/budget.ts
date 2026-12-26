import { inr } from './format.js';

/**
 * How one portion compares with the server-provided budget values. The default budget is a
 * preference (orders above it need an extra approval); a stated limit is hard (the server
 * refuses anything above it), so when one is active it names the label (M7B V-004).
 */
export function budgetFit(
  price: number,
  budget: number | null,
  limit: number | null,
): { label: string; tone: 'ok' | 'warn' | 'stop' } | null {
  if (limit !== null) {
    if (price > limit) return { label: `Above your ${inr(limit)} limit`, tone: 'stop' };
    // Below the hard limit but above the default budget: still needs the budget approval.
    if (budget !== null && price > budget)
      return { label: `Above ${inr(budget)} budget`, tone: 'warn' };
    return { label: `Within your ${inr(limit)} limit`, tone: 'ok' };
  }
  if (budget === null) return null;
  return price <= budget
    ? { label: `Within ${inr(budget)} budget`, tone: 'ok' }
    : { label: `Above ${inr(budget)} budget`, tone: 'warn' };
}

/** Dishes within the default budget first; otherwise the tool's own order is kept. */
export function budgetFirst<T extends { price_inr: number }>(
  dishes: T[],
  budget: number | null,
): T[] {
  if (budget === null) return dishes;
  return [
    ...dishes.filter((d) => d.price_inr <= budget),
    ...dishes.filter((d) => d.price_inr > budget),
  ];
}
