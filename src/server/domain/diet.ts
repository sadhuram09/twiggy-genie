import type { Diet, Dish, VegType } from './types.js';
import { DIETS, VEG_TYPES } from './types.js';

/**
 * Dietary compatibility, derived only from structured dataset fields
 * (`veg_type`, `jain_friendly`), never from dish names.
 *
 *   diet        | veg dish            | egg dish | nonveg dish
 *   ------------+---------------------+----------+------------
 *   veg         | yes                 | no       | no
 *   jain        | only if jain=true   | no       | no
 *   eggetarian  | yes                 | yes      | no
 *   nonveg      | yes                 | yes      | yes
 *
 * Conservative handling: an unknown diet allows nothing; an unknown veg_type is
 * treated as non-vegetarian; `jain_friendly` counts only when it is exactly `true`
 * on a `veg` dish (a "jain" flag on an egg/nonveg dish is inconsistent and ignored).
 *
 * Inconsistent structured metadata (decision D50): a dish classified `veg` that RECORDS the
 * egg allergen is treated as an egg dish (so it is not veg, not Jain). Both fields are
 * recorded facts; when they disagree the stricter reading wins. No ingredient is inferred
 * from names. The official dataset has no such dish (checked in M2); this guards re-imports.
 */
export type DietDecision =
  { compatible: true } | { compatible: false; code: 'DIET_CONFLICT'; message: string };

const STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

export function isKnownVegType(value: unknown): value is VegType {
  return typeof value === 'string' && (VEG_TYPES as readonly string[]).includes(value);
}

export function checkDiet(
  diet: Diet,
  dish: Pick<Dish, 'vegType' | 'jainFriendly' | 'name'> & {
    readonly allergens?: Dish['allergens'];
  },
): DietDecision {
  if (!(DIETS as readonly string[]).includes(diet)) {
    return {
      compatible: false,
      code: 'DIET_CONFLICT',
      message: 'Unknown diet; nothing is allowed',
    };
  }
  const vegType = effectiveVegType(dish);
  const jain = dish.jainFriendly === true && vegType === 'veg';

  switch (diet) {
    case 'nonveg':
      return { compatible: true };
    case 'eggetarian':
      return vegType === 'nonveg'
        ? conflict(`${dish.name} is non-vegetarian; your diet is eggetarian`)
        : { compatible: true };
    case 'veg':
      return vegType === 'veg'
        ? { compatible: true }
        : conflict(`${dish.name} is ${describe(vegType)}; your diet is vegetarian`);
    case 'jain':
      if (vegType !== 'veg')
        return conflict(`${dish.name} is ${describe(vegType)}; your diet is Jain`);
      return jain
        ? { compatible: true }
        : conflict(`${dish.name} is vegetarian but not marked Jain-friendly`);
  }
}

/**
 * The veg_type used for diet decisions: unknown → nonveg; `veg` with a recorded egg allergen →
 * egg (conflicting metadata resolved conservatively).
 */
export function effectiveVegType(dish: {
  readonly vegType: unknown;
  readonly allergens?: readonly string[];
}): VegType {
  const vegType: VegType = isKnownVegType(dish.vegType) ? dish.vegType : 'nonveg';
  if (vegType === 'veg' && dish.allergens?.includes('egg')) return 'egg';
  return vegType;
}

/** Stricter of two diets (e.g. a per-search "veg" filter can tighten a nonveg profile, never loosen). */
export function stricterDiet(a: Diet, b: Diet): Diet {
  return STRICTNESS[a] >= STRICTNESS[b] ? a : b;
}

function conflict(message: string): DietDecision {
  return { compatible: false, code: 'DIET_CONFLICT', message };
}

function describe(vegType: VegType): string {
  return vegType === 'egg' ? 'an egg dish' : vegType === 'nonveg' ? 'non-vegetarian' : 'vegetarian';
}
