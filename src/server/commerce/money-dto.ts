import { assertPaise } from '../domain/money.js';

/**
 * Rupee values in API responses. Amounts are stored and computed as integer paise; responses
 * show rupees as a JSON number with at most two decimals (dataset prices are whole rupees, so
 * in practice these are integers; 199999 paise → 1999.99).
 */
export function paiseToInr(paise: number): number {
  assertPaise(paise);
  return paise / 100;
}
