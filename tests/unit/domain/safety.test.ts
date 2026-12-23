import { describe, expect, it } from 'vitest';

import { HIGH_VALUE_THRESHOLD_PAISE } from '../../../src/server/domain/money.js';
import type { ApprovalCode } from '../../../src/server/domain/safety.js';
import {
  MAX_CART_ITEMS,
  evaluateDish,
  evaluateMoney,
  evaluateOrder,
} from '../../../src/server/domain/safety.js';
import { miniCatalog, profile } from '../../helpers/fixtures.js';

const catalog = miniCatalog();
const ALL_APPROVALS: ApprovalCode[] = ['over_default_budget', 'high_value_over_2000'];
const codes = (vs: readonly { code: string }[]) => vs.map((v) => v.code).sort();

describe('evaluateDish', () => {
  const bengaluruVeg = profile('veg', 'Bengaluru');

  it('allows a compatible dish at an open restaurant in the delivery city', () => {
    const d = catalog.dishes.get('D9001');
    const r = catalog.restaurants.get('R901');
    expect(evaluateDish(bengaluruVeg, d, r)).toMatchObject({ compatible: true, violations: [] });
  });

  it('reports a missing dish or restaurant as NOT_FOUND', () => {
    expect(codes(evaluateDish(bengaluruVeg, undefined, undefined, 'D0000').violations)).toEqual([
      'NOT_FOUND',
    ]);
    const d = catalog.dishes.get('D9001');
    expect(
      codes(evaluateDish(bengaluruVeg, d, catalog.restaurants.get('R902')).violations),
    ).toEqual(['NOT_FOUND']);
  });

  it('rejects closed restaurants and other cities', () => {
    const closed = evaluateDish(
      profile('nonveg', 'Bengaluru'),
      catalog.dishes.get('D9008'),
      catalog.restaurants.get('R903'),
    );
    expect(codes(closed.violations)).toEqual(['RESTAURANT_CLOSED']);
    const otherCity = evaluateDish(
      bengaluruVeg,
      catalog.dishes.get('D9009'),
      catalog.restaurants.get('R904'),
    );
    expect(codes(otherCity.violations)).toEqual(['OUT_OF_DELIVERY_AREA']);
  });

  it('collects every violation, not only the first', () => {
    const p = profile('veg', 'Pune', ['egg', 'tree_nut']);
    const e = evaluateDish(p, catalog.dishes.get('D9008'), catalog.restaurants.get('R903'));
    expect(codes(e.violations)).toEqual([
      'ALLERGEN_CONFLICT',
      'ALLERGEN_CONFLICT',
      'DIET_CONFLICT',
      'OUT_OF_DELIVERY_AREA',
      'RESTAURANT_CLOSED',
    ]);
  });
});

describe('evaluateMoney: thresholds are exact', () => {
  const run = (
    total: number,
    opts: { limit?: number | null; budget?: number | null; ack?: ApprovalCode[] } = {},
  ) =>
    evaluateMoney({
      totalPaise: total,
      explicitLimitPaise: opts.limit ?? null,
      defaultBudgetPaise: opts.budget ?? null,
      acknowledged: opts.ack ?? [],
    });

  it('₹1,999.99 and ₹2,000 need no high-value approval; ₹2,000.01 does', () => {
    expect(HIGH_VALUE_THRESHOLD_PAISE).toBe(200_000);
    expect(run(199_999).requiredApprovals).toEqual([]);
    expect(run(200_000).requiredApprovals).toEqual([]);
    expect(run(200_001).requiredApprovals).toEqual(['high_value_over_2000']);
  });

  it('the explicit limit is inclusive and hard: equal passes, one paisa over is BUDGET_EXCEEDED', () => {
    expect(run(200_000, { limit: 200_000 }).violations).toEqual([]);
    expect(codes(run(200_001, { limit: 200_000 }).violations)).toEqual(['BUDGET_EXCEEDED']);
    // Acknowledging every approval does not lift the explicit limit.
    expect(codes(run(200_001, { limit: 200_000, ack: ALL_APPROVALS }).violations)).toEqual([
      'BUDGET_EXCEEDED',
    ]);
  });

  it('the default budget needs approval only when exceeded', () => {
    expect(run(50_000, { budget: 50_000 }).requiredApprovals).toEqual([]);
    expect(run(50_001, { budget: 50_000 }).requiredApprovals).toEqual(['over_default_budget']);
  });

  it('the ₹2,000 rule is independent of the default budget', () => {
    // Budget is generous (₹5,000) yet ₹2,000.01 still needs the high-value approval.
    expect(run(200_001, { budget: 500_000 }).requiredApprovals).toEqual(['high_value_over_2000']);
    // Both apply when both are exceeded; each needs its own acknowledgement.
    const both = run(300_000, { budget: 100_000, ack: ['over_default_budget'] });
    expect(both.requiredApprovals).toEqual(['over_default_budget', 'high_value_over_2000']);
    expect(both.pendingApprovals).toEqual(['high_value_over_2000']);
  });

  it('rejects a non-positive explicit limit as a validation error', () => {
    expect(codes(run(100, { limit: 0 }).violations)).toEqual(['VALIDATION_ERROR']);
  });
});

describe('evaluateOrder', () => {
  const p = profile('nonveg', 'Bengaluru', [], 50_000);

  it('allows a valid order within budget', () => {
    const e = evaluateOrder({ profile: p, catalog, lines: [{ dishId: 'D9001', quantity: 2 }] });
    expect(e).toMatchObject({
      decision: 'allowed',
      totalPaise: 24_000,
      itemCount: 2,
      restaurantId: 'R901',
    });
  });

  it('requires approval over the default budget and allows it once acknowledged', () => {
    const lines = [{ dishId: 'D9004', quantity: 2 }]; // ₹600 > ₹500 budget
    expect(evaluateOrder({ profile: p, catalog, lines }).decision).toBe('approval_required');
    expect(
      evaluateOrder({ profile: p, catalog, lines, acknowledged: ['over_default_budget'] }).decision,
    ).toBe('allowed');
  });

  it('never lets an approval override a diet or allergen violation', () => {
    const vegPeanut = profile('veg', 'Bengaluru', ['dairy'], 10_000);
    for (const dishId of ['D9004', 'D9002']) {
      const e = evaluateOrder({
        profile: vegPeanut,
        catalog,
        lines: [{ dishId, quantity: 1 }],
        acknowledged: ALL_APPROVALS,
      });
      expect(e.decision).toBe('rejected');
      expect(
        e.violations.some((v) => v.code === 'DIET_CONFLICT' || v.code === 'ALLERGEN_CONFLICT'),
      ).toBe(true);
    }
  });

  it('rejects bad quantities, empty orders, duplicates and oversized carts', () => {
    const run = (lines: { dishId: string; quantity: number }[]) =>
      codes(evaluateOrder({ profile: p, catalog, lines }).violations);
    expect(run([])).toEqual(['CART_EMPTY']);
    expect(run([{ dishId: 'D9001', quantity: 0 }])).toEqual(['VALIDATION_ERROR']);
    expect(run([{ dishId: 'D9001', quantity: -2 }])).toEqual(['VALIDATION_ERROR']);
    expect(run([{ dishId: 'D9001', quantity: 1.5 }])).toEqual(['VALIDATION_ERROR']);
    expect(run([{ dishId: 'D9001', quantity: 21 }])).toEqual(['CART_LIMIT']);
    expect(
      run([
        { dishId: 'D9001', quantity: 1 },
        { dishId: 'D9001', quantity: 1 },
      ]),
    ).toEqual(['VALIDATION_ERROR']);
    // 3 lines × 20 = 60 items, above the 50-item cart cap; each line alone is valid.
    const big = ['D9001', 'D9002', 'D9003'].map((dishId) => ({ dishId, quantity: 20 }));
    expect(3 * 20).toBeGreaterThan(MAX_CART_ITEMS);
    expect(run(big)).toEqual(['CART_LIMIT']);
  });

  it('rejects mixing restaurants and unknown dishes', () => {
    const e = evaluateOrder({
      profile: p,
      catalog,
      lines: [
        { dishId: 'D9001', quantity: 1 },
        { dishId: 'D9006', quantity: 1 },
        { dishId: 'D0000', quantity: 1 },
      ],
    });
    expect(codes(e.violations)).toEqual(['CART_RESTAURANT_CONFLICT', 'NOT_FOUND']);
    expect(e.restaurantId).toBeNull();
  });

  it('hard violations win over approvals in the decision', () => {
    const e = evaluateOrder({
      profile: profile('nonveg', 'Bengaluru', [], 1_000),
      catalog,
      lines: [{ dishId: 'D9004', quantity: 1 }],
      explicitLimitPaise: 20_000,
    });
    expect(e.decision).toBe('rejected');
    expect(codes(e.violations)).toEqual(['BUDGET_EXCEEDED']);
    expect(e.requiredApprovals).toEqual(['over_default_budget']);
  });
});
