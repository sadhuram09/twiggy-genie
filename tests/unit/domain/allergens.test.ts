import { describe, expect, it } from 'vitest';

import {
  AllergenInputError,
  checkAllergens,
  mergeAllergens,
  normalizeAllergens,
  normalizeAllergenTerm,
} from '../../../src/server/domain/allergens.js';
import type { AllergenToken, VegType } from '../../../src/server/domain/types.js';

const dishOf = (name: string, allergens: AllergenToken[], vegType: VegType = 'veg') => ({
  name,
  allergens,
  vegType,
});

describe('normalizeAllergenTerm', () => {
  it('lowercases, trims and joins spaces/hyphens with underscores', () => {
    expect(normalizeAllergenTerm('  Tree Nut ')).toBe('tree_nut');
    expect(normalizeAllergenTerm('TREE-NUT')).toBe('tree_nut');
    expect(normalizeAllergenTerm('tree  -  nut')).toBe('tree_nut');
  });

  it('rejects empty, overlong or symbol-only input instead of dropping it', () => {
    expect(() => normalizeAllergenTerm('   ')).toThrow(AllergenInputError);
    expect(() => normalizeAllergenTerm('x'.repeat(41))).toThrow(AllergenInputError);
    expect(() => normalizeAllergenTerm('<script>')).toThrow(AllergenInputError);
  });
});

describe('normalizeAllergens', () => {
  it('maps aliases onto the seven recorded tokens', () => {
    const n = normalizeAllergens([
      'Milk',
      'paneer',
      'maida',
      'soya',
      'groundnut',
      'kaju',
      'prawns',
      'Eggs',
    ]);
    expect(n.tracked).toEqual(['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut']);
    expect(n.untracked).toEqual([]);
  });

  it('expands unspecified "nuts" to both peanut and tree_nut (conservative)', () => {
    expect(normalizeAllergens(['nuts']).tracked).toEqual(['peanut', 'tree_nut']);
  });

  it('keeps untracked allergens (fish, sesame) instead of dropping them', () => {
    const n = normalizeAllergens(['fish', 'sesame']);
    expect(n.tracked).toEqual([]);
    expect(n.untracked.map((u) => u.term)).toEqual(['fish', 'sesame']);
    expect(n.untracked.every((u) => u.recognised)).toBe(true);
  });

  it('maps "seafood" to shellfish AND untracked fish', () => {
    const n = normalizeAllergens(['seafood']);
    expect(n.tracked).toEqual(['shellfish']);
    expect(n.untracked.map((u) => u.term)).toEqual(['fish']);
  });

  it('keeps unknown allergens as unrecognised untracked terms', () => {
    const n = normalizeAllergens(['Kiwi Fruit']);
    expect(n.untracked).toEqual([
      { term: 'kiwi_fruit', keywords: ['kiwi fruit'], recognised: false },
    ]);
  });

  it('is order-insensitive and de-duplicates', () => {
    expect(normalizeAllergens(['soy', 'Dairy', 'milk'])).toEqual(
      normalizeAllergens(['milk', 'SOY', 'dairy', 'soy']),
    );
    expect(normalizeAllergens(['soy', 'Dairy', 'milk']).tracked).toEqual(['dairy', 'soy']);
  });

  it('caps the number of terms', () => {
    expect(() => normalizeAllergens(Array.from({ length: 21 }, (_, i) => `a${i}`))).toThrow(
      AllergenInputError,
    );
  });
});

describe('checkAllergens', () => {
  it('blocks a recorded allergen, comparing as a set (token order varies)', () => {
    const r = checkAllergens(normalizeAllergens(['soy']), dishOf('Noodles', ['gluten', 'soy']));
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0]).toMatchObject({
      code: 'ALLERGEN_CONFLICT',
      allergen: 'soy',
      source: 'recorded',
    });
  });

  it('reports every conflicting allergen when several apply', () => {
    const r = checkAllergens(
      normalizeAllergens(['dairy', 'egg', 'tree_nut']),
      dishOf('Brownie', ['egg', 'tree_nut', 'dairy'], 'egg'),
    );
    expect(r.conflicts.map((c) => c.allergen).sort()).toEqual(['dairy', 'egg', 'tree_nut']);
  });

  it('blocks an egg dish for an egg allergy even when egg is not in its recorded list', () => {
    const r = checkAllergens(normalizeAllergens(['egg']), dishOf('Omelette Roll', [], 'egg'));
    expect(r.conflicts).toEqual([expect.objectContaining({ allergen: 'egg', source: 'veg_type' })]);
  });

  it('blocks fish dishes by name although the dataset records no fish allergen', () => {
    const fish = normalizeAllergens(['fish']);
    for (const name of ['Fish Fry', 'Surmai Tawa', 'Pomfret Curry', 'Masala Fish']) {
      expect(checkAllergens(fish, dishOf(name, [], 'nonveg')).conflicts[0]).toMatchObject({
        allergen: 'fish',
        source: 'name_keyword',
      });
    }
  });

  it('does not match keywords inside other words', () => {
    // "selfish" must not match "fish"; whole-word matching only.
    expect(
      checkAllergens(normalizeAllergens(['fish']), dishOf('Selfish Sundae', [])).conflicts,
    ).toEqual([]);
  });

  it('classifies an untracked allergen without a name match as unverifiable (not safe)', () => {
    const r = checkAllergens(normalizeAllergens(['fish']), dishOf('Chicken Curry', [], 'nonveg'));
    expect(r.conflicts).toEqual([]);
    expect(r.unverifiable).toEqual([
      expect.objectContaining({
        code: 'ALLERGEN_UNVERIFIABLE',
        allergen: 'fish',
        source: 'untracked',
      }),
    ]);
    expect(r.unverifiable[0]!.message).toMatch(/cannot be confirmed free of it/);
  });

  it('a confirmed name conflict is reported once, as a conflict, not also as unverifiable', () => {
    const r = checkAllergens(normalizeAllergens(['fish']), dishOf('Fish Fry', [], 'nonveg'));
    expect(r.conflicts.map((c) => c.allergen)).toEqual(['fish']);
    expect(r.unverifiable).toEqual([]);
  });

  it('tracked allergens with no recorded conflict are not unverifiable', () => {
    const r = checkAllergens(normalizeAllergens(['peanut', 'soy']), dishOf('Plain Rice', []));
    expect(r.conflicts).toEqual([]);
    expect(r.unverifiable).toEqual([]);
  });

  it('matches an unknown allergen literally against the dish name', () => {
    const r = checkAllergens(normalizeAllergens(['mango']), dishOf('Mango Lassi', ['dairy']));
    expect(r.conflicts).toEqual([
      expect.objectContaining({ allergen: 'mango', source: 'name_keyword' }),
    ]);
  });

  it('never treats an empty allergen list as a safety claim for untracked allergens', () => {
    const r = checkAllergens(normalizeAllergens(['sesame', 'kiwi']), dishOf('Plain Rice', []));
    expect(r.conflicts).toEqual([]);
    expect(r.unverifiable.map((u) => u.allergen)).toEqual(['kiwi', 'sesame']);
  });

  it('adds a peanut note for tree-nut users and vice versa (no block)', () => {
    const t = checkAllergens(normalizeAllergens(['tree_nut']), dishOf('Chikki', ['peanut']));
    expect(t.conflicts).toEqual([]);
    expect(t.advisories.map((a) => a.code)).toEqual(['PEANUT_TREE_NUT_NOTE']);
  });

  it('merging per-request exclusions can only add restrictions', () => {
    const base = normalizeAllergens(['peanut']);
    const merged = mergeAllergens(base, ['soy']);
    expect(merged.tracked).toEqual(['peanut', 'soy']);
    expect(mergeAllergens(base, [])).toBe(base);
  });
});

describe('common spellings map to the recorded token (A1-13)', () => {
  it.each([
    ['soya bean', ['soy']],
    ['Shell fish', ['shellfish']],
    ['crustaceans', ['shellfish']],
    ['cashew nuts', ['tree_nut']],
    ['gluten-free', ['gluten']],
    ['dairy free', ['dairy']],
    ['nut-free', ['peanut', 'tree_nut']],
  ])('%j → %j (no longer unverifiable)', (term, tracked) => {
    const n = normalizeAllergens([term]);
    expect(n.tracked).toEqual(tracked);
    expect(n.untracked).toEqual([]);
  });

  it('"sesame seeds" is the untracked sesame allergen (still unverifiable, still blocks)', () => {
    expect(
      normalizeAllergens(['sesame seeds']).untracked.map((u) => [u.term, u.recognised]),
    ).toEqual([['sesame', true]]);
  });
});
