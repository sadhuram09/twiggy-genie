import { describe, expect, it } from 'vitest';

import { budgetFirst, budgetFit } from '../../src/web/lib/budget.js';
import { orderRef } from '../../src/web/lib/format.js';

describe('budgetFit (dish budget labels from server values)', () => {
  it('labels dishes against the default budget', () => {
    expect(budgetFit(399, 400, null)).toEqual({ label: 'Within ₹400 budget', tone: 'ok' });
    expect(budgetFit(400, 400, null)?.tone).toBe('ok');
    expect(budgetFit(409, 400, null)).toEqual({ label: 'Above ₹400 budget', tone: 'warn' });
  });
  it('a stated hard limit takes precedence over the default budget', () => {
    expect(budgetFit(350, 400, 300)).toEqual({ label: 'Above your ₹300 limit', tone: 'stop' });
    expect(budgetFit(250, null, 300)).toEqual({ label: 'Within your ₹300 limit', tone: 'ok' });
  });

  it('an active stated limit takes precedence over the default budget in the label (M7B V-004)', () => {
    // Profile default ₹500, "under ₹300" stated in the conversation, ₹184 portion.
    expect(budgetFit(184, 500, 300)).toEqual({ label: 'Within your ₹300 limit', tone: 'ok' });
    expect(budgetFit(301, 500, 300)).toEqual({ label: 'Above your ₹300 limit', tone: 'stop' });
    // A stated limit above the default budget: the default-budget approval still applies.
    expect(budgetFit(600, 500, 800)).toEqual({ label: 'Above ₹500 budget', tone: 'warn' });
    expect(budgetFit(450, 500, 800)).toEqual({ label: 'Within your ₹800 limit', tone: 'ok' });
  });
  it('no label without any budget', () => {
    expect(budgetFit(999, null, null)).toBeNull();
  });
});

describe('budgetFirst', () => {
  it('puts dishes within the default budget first and keeps the tool order otherwise', () => {
    const d = [{ price_inr: 409 }, { price_inr: 272 }, { price_inr: 500 }, { price_inr: 100 }];
    expect(budgetFirst(d, 400).map((x) => x.price_inr)).toEqual([272, 100, 409, 500]);
    expect(budgetFirst(d, null)).toBe(d);
  });
});

describe('orderRef', () => {
  it('shows a short reference from the end of the order id', () => {
    expect(orderRef('ord_U9-x2BT5JBXtD-rRxv3LiQ')).toBe('#xv3LiQ');
  });
});
