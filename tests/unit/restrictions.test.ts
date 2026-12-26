import { describe, expect, it } from 'vitest';

import {
  detectRestrictions,
  mergeRestrictions,
  restrictionNotice,
} from '../../src/server/genie/restrictions.js';

describe('restrictions stated in chat (A1-04)', () => {
  it.each([
    ["I'm allergic to peanuts", ['peanut'], null],
    ['my son has a dairy allergy', ['dairy'], null],
    ["I can't eat gluten", ['gluten'], null],
    ['avoid cashews please', ['tree_nut'], null],
    ['मुझे मूंगफली से एलर्जी है', ['peanut'], null],
    ['dairy nahi kha sakta', ['dairy'], null],
    ['something without dairy', ['dairy'], null],
    ["I'm allergic to nuts, is this ok?", ['tree_nut', 'peanut'], null],
    ["I'm allergic to fish", ['fish'], null],
    ['we are jain', [], 'jain'],
    ["I don't eat meat", [], 'veg'],
    ["I'm vegan", ['dairy', 'egg'], 'veg'],
    // A2: a list of allergens is read as a whole, not only its first item.
    [
      'I am allergic to mustard and sesame and shellfish and soy',
      ['shellfish', 'soy', 'sesame', 'mustard'],
      null,
    ],
    ['allergic to peanuts, cashews and milk', ['dairy', 'peanut', 'tree_nut'], null],
    ['peanut and sesame allergy', ['peanut', 'sesame'], null],
    ['मूंगफली और तिल से एलर्जी है', ['peanut', 'sesame'], null],
    ['avoid egg or fish please', ['egg', 'fish'], null],
  ])('%j → %j %j', (text, allergens, diet) => {
    expect(detectRestrictions(text)).toEqual({ allergens, diet });
  });

  it.each([
    'is it dairy free?', // a question about a dish (found by the A1-FIX real-model check)
    'kya yeh dairy free hai?',
    'Does it come without egg?',
    "I'm not allergic to peanuts",
    'show me peanut chutney',
    'egg biryani please',
  ])('%j is not a restriction', (text) => {
    expect(detectRestrictions(text)).toEqual({ allergens: [], diet: null });
  });

  it('only ever tightens within a conversation', () => {
    expect(
      mergeRestrictions(
        { allergens: ['dairy'], diet: 'jain' },
        { allergens: ['egg'], diet: 'veg' },
      ),
    ).toEqual({ allergens: ['dairy', 'egg'], diet: 'jain' });
  });

  it('says plainly that the restriction is not in the profile, and when it cannot be checked', () => {
    expect(restrictionNotice({ allergens: ['peanut'], diet: null }, 'en')).toMatch(
      /Noted for this conversation: peanut\..*isn't saved in your profile.*add it in Settings/,
    );
    expect(restrictionNotice({ allergens: ['sesame'], diet: null }, 'en')).toMatch(
      /does not record sesame, so I can't confirm any dish is free of it/,
    );
  });
});
