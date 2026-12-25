import { inr } from './format.js';

/**
 * How one portion compares with the server-provided budget values. The default budget is a
 * preference (orders above it need an extra approval); a stated limit is hard (the server
 * refuses anything above it).
 */
export function budgetFit(
  price: number,
  budget: number | null,
  limit: number | null,
): { label: string; tone: 'ok' | 'warn' | 'stop' } | null {
  if (limit !== null && price > limit)
    return { label: `Above your ${inr(limit)} limit`, tone: 'stop' };
  if (budget === null)
    return limit !== null ? { label: `Within ${inr(limit)} limit`, tone: 'ok' } : null;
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
