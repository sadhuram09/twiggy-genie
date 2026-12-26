import { describe, expect, it } from 'vitest';

import type { AllergenFact } from '../../src/server/genie/allergen-claims.js';
import {
  AllergenClaimGate,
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

describe('allergen claims keyed by dish id, in Hindi, and before output (A1-05)', () => {
  const collect = (data: unknown) => {
    const into = new Map<string, AllergenFact>();
    collectAllergenFacts(data, into);
    return into;
  };
  // Two restaurants sell a dish with the same name; only one records dairy.
  const TWO = {
    results: [
      { matching_dishes: [{ id: 'D1001', name: 'Paneer Roll', recorded_allergens: ['dairy'] }] },
      { matching_dishes: [{ id: 'D2002', name: 'Paneer Roll', recorded_allergens: [] }] },
    ],
  };

  it('two dishes with the same name are both kept; a denial is corrected if either records it', () => {
    const facts = collect(TWO);
    expect([...facts.keys()].sort()).toEqual(['D1001', 'D2002']);
    expect(allergenCorrection('Paneer Roll: no recorded dairy.', facts)).toMatch(
      /Paneer Roll \[D1001\]: dairy/,
    );
  });

  it('recognises Hindi allergen denials', () => {
    expect(deniedAllergens('इसमें डेयरी नहीं है')).toEqual(['dairy']);
    expect(deniedAllergens('बिना दूध के बना है')).toEqual(['dairy']);
    expect(deniedAllergens('यह मूंगफली-मुक्त है')).toEqual(['peanut']);
    expect(deniedAllergens('इसमें दर्ज एलर्जेन: डेयरी')).toEqual([]);
  });

  const run = (chunks: string[], facts: Map<string, AllergenFact>, lang = 'en' as const) => {
    const gate = new AllergenClaimGate(() => facts, lang);
    return chunks.map((c) => gate.push(c)).join('') + gate.flush();
  };

  it('a contradicted denial never reaches the output, even split across chunks', () => {
    const facts = collect(TWO);
    const out = run(['Here it is. Paneer Roll has no rec', 'orded dairy. Enjoy!'], facts);
    expect(out).not.toMatch(/no recorded dairy/);
    expect(out).toMatch(
      /^Here it is\. \(Correction from the catalogue, recorded allergens: Paneer Roll \[D1001\]: dairy/,
    );
    expect(out).toMatch(/Enjoy!$/);
  });

  it('an unchecked denial is replaced by a fixed caveat; a backed one and questions pass', () => {
    const dal = collect({ dishes: [{ id: 'D3003', name: 'Dal Tadka', recorded_allergens: [] }] });
    expect(run(['These are all dairy-free.\n', 'Pick one.'], dal)).toBe(
      "(An allergen statement Genie couldn't check against the catalogue was removed. Each dish card shows its recorded allergens; a missing record is not a guarantee.)\nPick one.",
    );
    expect(run(['Dal Tadka: no recorded dairy.'], dal)).toBe('Dal Tadka: no recorded dairy.');
    expect(run(['Do you want something dairy-free?'], dal)).toBe(
      'Do you want something dairy-free?',
    );
    expect(run(['इसमें डेयरी नहीं है।'], dal, 'hindi' as never)).toMatch(/^\(एक एलर्जेन कथन हटाया गया/);
  });
});

describe('over-limit note after a cart change (M7B V-003)', () => {
  it('states the trusted subtotal and the stated limit in the reply language', () => {
    expect(overLimitNote(368, 300, 'en')).toMatch(/subtotal is ₹368, above the ₹300 limit/);
    expect(overLimitNote(368, 300, 'hinglish')).toMatch(/₹368 hai, jo .* ₹300 ki limit se zyada/);
    expect(overLimitNote(368, 300, 'hindi')).toMatch(/₹368.*₹300/);
  });
});
