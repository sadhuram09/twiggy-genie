import { describe, expect, it } from 'vitest';

import { checkDiet, effectiveVegType, stricterDiet } from '../../../src/server/domain/diet.js';
import type { Diet, VegType } from '../../../src/server/domain/types.js';

type Cell = { vegType: VegType; jain: boolean };
const CELLS: Cell[] = [
  { vegType: 'veg', jain: true },
  { vegType: 'veg', jain: false },
  { vegType: 'egg', jain: false },
  { vegType: 'nonveg', jain: false },
];

// Expected outcome for every (diet × dish class) pair, written out in full.
const MATRIX: Record<Diet, boolean[]> = {
  //          veg+jain  veg   egg    nonveg
  jain: [true, false, false, false],
  veg: [true, true, false, false],
  eggetarian: [true, true, true, false],
  nonveg: [true, true, true, true],
};

describe('checkDiet: full matrix', () => {
  for (const [diet, row] of Object.entries(MATRIX) as [Diet, boolean[]][]) {
    CELLS.forEach((cell, i) => {
      const expected = row[i];
      it(`${diet} × ${cell.vegType}${cell.jain ? '+jain' : ''} → ${expected ? 'allowed' : 'DIET_CONFLICT'}`, () => {
        const result = checkDiet(diet, {
          name: 'X',
          vegType: cell.vegType,
          jainFriendly: cell.jain,
        });
        expect(result.compatible).toBe(expected);
        if (!result.compatible) expect(result.code).toBe('DIET_CONFLICT');
      });
    });
  }
});

describe('checkDiet: conservative handling of inconsistent or unknown data', () => {
  it('ignores a jain flag on an egg or nonveg dish (inconsistent record)', () => {
    expect(checkDiet('jain', { name: 'X', vegType: 'egg', jainFriendly: true }).compatible).toBe(
      false,
    );
    expect(checkDiet('jain', { name: 'X', vegType: 'nonveg', jainFriendly: true }).compatible).toBe(
      false,
    );
  });

  it('treats a veg dish that records the egg allergen as an egg dish (D50)', () => {
    const dish = {
      name: 'X',
      vegType: 'veg' as const,
      jainFriendly: true,
      allergens: ['egg' as const],
    };
    expect(checkDiet('veg', dish).compatible).toBe(false);
    expect(checkDiet('jain', dish).compatible).toBe(false);
    expect(checkDiet('eggetarian', dish).compatible).toBe(true);
    expect(effectiveVegType(dish)).toBe('egg');
    // Other recorded allergens never change the diet class.
    expect(checkDiet('jain', { ...dish, allergens: ['dairy' as const] }).compatible).toBe(true);
  });

  it('treats an unknown veg_type as non-vegetarian', () => {
    const vegType = 'mystery' as unknown as VegType;
    expect(checkDiet('veg', { name: 'X', vegType, jainFriendly: false }).compatible).toBe(false);
    expect(checkDiet('eggetarian', { name: 'X', vegType, jainFriendly: false }).compatible).toBe(
      false,
    );
    expect(checkDiet('nonveg', { name: 'X', vegType, jainFriendly: false }).compatible).toBe(true);
  });

  it('treats a missing (non-boolean) jain flag as not Jain', () => {
    const jainFriendly = undefined as unknown as boolean;
    expect(checkDiet('jain', { name: 'X', vegType: 'veg', jainFriendly }).compatible).toBe(false);
  });

  it('allows nothing for an unknown diet', () => {
    const diet = 'pescatarian' as unknown as Diet;
    expect(checkDiet(diet, { name: 'X', vegType: 'veg', jainFriendly: true }).compatible).toBe(
      false,
    );
  });

  it('never infers diet from the dish name', () => {
    // A name that sounds vegetarian does not make an egg dish acceptable, and vice versa.
    expect(
      checkDiet('veg', { name: 'Garden Salad', vegType: 'egg', jainFriendly: false }).compatible,
    ).toBe(false);
    expect(
      checkDiet('veg', { name: 'Chicken-style Soya', vegType: 'veg', jainFriendly: false })
        .compatible,
    ).toBe(true);
  });
});

describe('stricterDiet', () => {
  it('only ever tightens', () => {
    expect(stricterDiet('nonveg', 'veg')).toBe('veg');
    expect(stricterDiet('jain', 'eggetarian')).toBe('jain');
    expect(stricterDiet('veg', 'jain')).toBe('jain');
    expect(stricterDiet('eggetarian', 'eggetarian')).toBe('eggetarian');
  });
});
