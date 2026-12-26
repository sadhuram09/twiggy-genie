import { describe, expect, it } from 'vitest';

import type { AllergenFact } from '../../src/server/genie/allergen-claims.js';
import {
  allergenCorrection,
  collectAllergenFacts,
  deniedAllergens,
} from '../../src/server/genie/allergen-claims.js';
import { overLimitNote } from '../../src/server/genie/agent.js';

// M7B V-002: the reply that was observed in production, for a dish whose record lists dairy.
const OBSERVED =
  'Aapke cart mein Chaat House 49 se yeh item hai: - **Kadai Paneer (Combo)** × 2 – ₹368 (Subtotal: ₹368, ETA: 56 minutes, no recorded dairy).';

const facts = (...list: AllergenFact[]) => new Map(list.map((f) => [f.name.toLowerCase(), f]));
const KADAI: AllergenFact = { name: 'Kadai Paneer (Combo)', allergens: ['dairy'] };
const DAL: AllergenFact = { name: 'Dal Tadka', allergens: [] };

describe('allergen claims in model replies (M7B V-002)', () => {
  it('finds denials of an allergen, in English and Hinglish', () => {
    expect(deniedAllergens(OBSERVED)).toEqual(['dairy']);
    expect(deniedAllergens('no recorded dairy other than standard')).toEqual(['dairy']);
    expect(deniedAllergens('This one is dairy-free.')).toEqual(['dairy']);
    expect(deniedAllergens("It doesn't contain any peanuts.")).toEqual(['peanut']);
    expect(deniedAllergens('Isme dairy nahi hai')).toEqual(['dairy']);
    expect(deniedAllergens('bina anda wala')).toEqual(['egg']);
  });

  it('does not read recorded-allergen statements or unrelated words as denials', () => {
    expect(deniedAllergens('Contains (recorded): Dairy')).toEqual([]);
    expect(deniedAllergens('Kadai Paneer contains, recorded: dairy.')).toEqual([]);
    expect(deniedAllergens('300 ke andar paneer')).toEqual([]); // "andar" is not "anda"
    expect(deniedAllergens('No problem, added it.')).toEqual([]);
  });

  it('corrects the observed reply from the catalogue facts', () => {
    const note = allergenCorrection(OBSERVED, facts(KADAI), 'hinglish');
    expect(note).toContain('Kadai Paneer (Combo): dairy');
    expect(note).toMatch(/galat/);
    expect(allergenCorrection(OBSERVED, facts(KADAI))).toMatch(
      /Correction from the catalogue, recorded allergens: Kadai Paneer \(Combo\): dairy/,
    );
  });

  it('leaves true or unrelated statements alone', () => {
    expect(
      allergenCorrection('Kadai Paneer (Combo): contains, recorded: dairy.', facts(KADAI)),
    ).toBeNull();
    expect(
      allergenCorrection('Kadai Paneer (Combo), no recorded peanut.', facts(KADAI)),
    ).toBeNull();
    // The reply names Dal Tadka (no recorded dairy): checked against that dish only.
    expect(allergenCorrection('Dal Tadka: no recorded dairy.', facts(KADAI, DAL))).toBeNull();
    // No facts this turn: nothing to check against.
    expect(allergenCorrection(OBSERVED, facts())).toBeNull();
  });

  it('collects { name, recorded_allergens } from nested tool results', () => {
    const into = new Map<string, AllergenFact>();
    collectAllergenFacts(
      {
        lines: [{ dish_id: 'D1', name: 'Kadai Paneer (Combo)', recorded_allergens: ['dairy'] }],
        results: [{ matching_dishes: [{ name: 'Dal Tadka', recorded_allergens: [] }] }],
      },
      into,
    );
    expect(into.get('kadai paneer (combo)')?.allergens).toEqual(['dairy']);
    expect(into.get('dal tadka')?.allergens).toEqual([]);
  });
});

describe('over-limit note after a cart change (M7B V-003)', () => {
  it('states the trusted subtotal and the stated limit in the reply language', () => {
    expect(overLimitNote(368, 300, 'en')).toMatch(/subtotal is ₹368, above the ₹300 limit/);
    expect(overLimitNote(368, 300, 'hinglish')).toMatch(/₹368 hai, jo .* ₹300 ki limit se zyada/);
    expect(overLimitNote(368, 300, 'hindi')).toMatch(/₹368.*₹300/);
  });
});
