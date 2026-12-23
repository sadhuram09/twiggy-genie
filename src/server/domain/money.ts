/**
 * Exact money handling. All amounts are integer paise (1 INR = 100 paise).
 * No floating-point arithmetic is ever used for prices or totals.
 */
export const PAISE_PER_RUPEE = 100;

/** Orders above this total need a separate, explicit high-value approval (brief: "above ₹2,000"). */
export const HIGH_VALUE_THRESHOLD_PAISE = 2_000 * PAISE_PER_RUPEE;

export class MoneyError extends Error {
  override readonly name = 'MoneyError';
}

export function assertPaise(value: number, label = 'amount'): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MoneyError(`${label} must be a non-negative integer number of paise`);
  }
  return value;
}

/** Whole rupees (dataset prices, tool inputs) to paise. */
export function rupeesToPaise(rupees: number): number {
  if (!Number.isSafeInteger(rupees) || rupees < 0) {
    throw new MoneyError('rupee amount must be a non-negative whole number');
  }
  return assertPaise(rupees * PAISE_PER_RUPEE);
}

/**
 * Parses a decimal rupee string ("1999.99", "2000", "2000.5") to paise exactly,
 * without floating point. At most two decimal places.
 */
export function parseRupeesToPaise(text: string): number {
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) throw new MoneyError('invalid rupee amount');
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? '').padEnd(2, '0'));
  return assertPaise(whole * PAISE_PER_RUPEE + fraction);
}

/** Exact sum of line totals (unitPaise × quantity). */
export function sumLines(lines: readonly { unitPaise: number; quantity: number }[]): number {
  let total = 0;
  for (const { unitPaise, quantity } of lines) {
    assertPaise(unitPaise, 'unit price');
    if (!Number.isSafeInteger(quantity) || quantity < 0) throw new MoneyError('invalid quantity');
    total += unitPaise * quantity;
    assertPaise(total, 'total');
  }
  return total;
}

/** Whole-rupee view for agent-facing outputs; only valid when paise is a multiple of 100. */
export function paiseToWholeRupees(paise: number): number {
  assertPaise(paise);
  if (paise % PAISE_PER_RUPEE !== 0) throw new MoneyError('amount is not a whole rupee value');
  return paise / PAISE_PER_RUPEE;
}

/** Display string, e.g. "₹2,058" or "₹1,999.99". Formatting only; never parsed back. */
export function formatInr(paise: number): string {
  assertPaise(paise);
  const rupees = Math.trunc(paise / PAISE_PER_RUPEE);
  const rest = paise % PAISE_PER_RUPEE;
  const grouped = rupees.toLocaleString('en-IN');
  return rest === 0 ? `₹${grouped}` : `₹${grouped}.${String(rest).padStart(2, '0')}`;
}
