/**
 * A1-04: allergens and stricter diets the user states in chat but has not saved in their profile.
 *
 * The profile is what the server enforces on every channel. A restriction said only in a Genie
 * conversation is kept in that conversation's state and enforced by Genie's trusted code
 * with the same rule engine as the profile (evaluateDish, through a trusted dependency): searches
 * are narrowed, conflicting dishes are withheld from results and cards, and an add, a preview or
 * a placement that conflicts is refused. Allergens the catalogue does not record (fish, sesame,
 * mustard) are ALLERGEN_UNVERIFIABLE there, so they block rather than pass. Genie says plainly that the restriction applies to
 * this conversation only and that saving it in the profile protects every order.
 */

/** Allergens the catalogue does not record: absence cannot be confirmed for any dish. */
const UNRECORDED = ['fish', 'sesame', 'mustard'];
export type TempDiet = 'eggetarian' | 'veg' | 'jain';

export interface Restrictions {
  allergens: string[];
  diet: TempDiet | null;
}

const ALLERGEN_WORDS: Record<string, string> = {
  dairy: 'dairy|milk|lactose|doodh|दूध|डेयरी',
  egg: 'eggs?|anda|ande|अंडा|अंडे',
  gluten: 'gluten|wheat|gehu|gehun|गेहूं|ग्लूटेन',
  peanut: 'peanuts?|groundnuts?|moongphali|mungfali|मूंगफली',
  shellfish: 'shellfish|prawns?|shrimps?|crabs?|jhinga|झींगा',
  soy: 'soy|soya|सोया',
  tree_nut: 'tree[ _-]?nuts?|cashews?|almonds?|walnuts?|pistachios?|kaju|badam|काजू|बादाम',
  fish: 'fish|machli|machhli|मछली',
  sesame: 'sesame|til|तिल',
  mustard: 'mustard|sarson|सरसों',
  /** A bare "nut" may mean tree nuts or peanuts: both apply. */
  nuts: 'nuts?',
};

/** Any allergen word; a list ("mustard, sesame and soy") is read as a whole (A2). */
const ANY = Object.values(ALLERGEN_WORDS).join('|');
const JOIN = String.raw`\s*(?:,|&|/|\band\b|\bor\b|\baur\b|और)\s*`;
/** Earlier items of a list before this word: "allergic to mustard and sesame". */
const BEFORE = `(?:(?:${ANY})(?![\\p{L}])${JOIN})*`;
/** Later items of a list after this word: "peanut and sesame allergy". */
const AFTER = `(?:${JOIN}(?:${ANY})(?![\\p{L}]))*`;

function cuePatterns(a: string): RegExp[] {
  const x = `${BEFORE}(?:${a})`;
  const y = `(?:${a})${AFTER}`;
  return [
    new RegExp(String.raw`allerg(?:ic|y)\s+(?:to|from|with)\s+(?:any\s+)?${x}(?![\p{L}])`, 'iu'),
    new RegExp(String.raw`(?<![\p{L}])${y}\s+(?:allergy|allergies|intolerance|sensitivity)`, 'iu'),
    new RegExp(String.raw`intolerant\s+to\s+${x}(?![\p{L}])`, 'iu'),
    new RegExp(
      String.raw`(?:can'?t|cannot|can not|must not|mustn'?t|don'?t|do not|shouldn'?t)\s+(?:eat|have|take)\s+(?:any\s+)?${x}(?![\p{L}])`,
      'iu',
    ),
    new RegExp(String.raw`(?:avoid|avoiding)\s+(?:any\s+)?${x}(?![\p{L}])`, 'iu'),
    new RegExp(String.raw`(?<![\p{L}])no\s+${x}\s+(?:please|for me|today|at all)`, 'iu'),

    // Hinglish and Hindi: "peanut se allergy", "dairy nahi kha sakta", "मूंगफली से एलर्जी".
    new RegExp(String.raw`(?<![\p{L}])${y}\s+(?:se|ki|से|की)\s+(?:allergy|एलर्जी)`, 'iu'),
    new RegExp(
      String.raw`(?<![\p{L}])${y}\s+(?:nahi|nahin|नहीं)\s+(?:kha|खा)\s*(?:sakta|sakti|sakte|सकता|सकती|सकते)`,
      'iu',
    ),
  ];
}
/**
 * Weaker cues ("without dairy", "dairy-free"): a request in a statement, but in a question they
 * ask about a dish ("is it dairy free?"), which is not a restriction (A1-FIX real-model check).
 */
function weakPatterns(a: string): RegExp[] {
  const x = `${BEFORE}(?:${a})`;
  return [
    new RegExp(String.raw`(?:without|w/o)\s+(?:any\s+)?${x}(?![\p{L}])`, 'iu'),
    new RegExp(String.raw`(?<![\p{L}])${x}[\s-]?free(?![\p{L}])`, 'iu'),
  ];
}
const CUES: [string, RegExp[], RegExp[]][] = Object.entries(ALLERGEN_WORDS).map(([k, v]) => [
  k,
  cuePatterns(v),
  weakPatterns(v),
]);
const QUESTION = /\?\s*$|^\s*(?:is|are|does|do|did|can|could|will|would|has|have|kya|क्या)\b/iu;
const NOT_ALLERGIC =
  /\b(?:not|no longer|never been)\s+allergic\b|\bno\s+(?:food\s+)?allerg(?:y|ies)\b|allergic nahi/i;

const DIET_RULES: [TempDiet, RegExp][] = [
  [
    'jain',
    /\b(?:i'?m|i am|we are|we're)\s+(?:a\s+)?jain\b|\bjain\s+(?:food|only|diet|khana)\b|\bonly\s+jain\b/i,
  ],
  [
    'veg',
    /\b(?:i'?m|i am|we are|we're)\s+(?:a\s+)?(?:vegetarian|veg|vegan)\b|\b(?:only|pure|strictly)\s+(?:veg|vegetarian)\b|\b(?:veg|vegetarian)\s+only\b|\bno\s+(?:meat|non[- ]?veg|chicken|mutton)\b|\b(?:don'?t|do not|can'?t|never)\s+eat\s+(?:meat|non[- ]?veg)\b|\bnon[- ]?veg\s+(?:nahi|mat)\b|शाकाहारी/i,
  ],
  [
    'eggetarian',
    /\b(?:i'?m|i am)\s+(?:an\s+)?eggetarian\b|\b(?:veg|vegetarian)\s+(?:and|or|\+)\s+eggs?\s+only\b/i,
  ],
];
const VEGAN = /\bvegan\b/i;
const STRICTNESS: Record<TempDiet | 'nonveg', number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

/** True when diet a is stricter than b. */
export const stricterThan = (a: TempDiet, b: TempDiet | 'nonveg' | null): boolean =>
  b === null || STRICTNESS[a] > STRICTNESS[b];

/** Restrictions stated in this message (empty when none, or when the user denies an allergy). */
export function detectRestrictions(text: string): Restrictions {
  const t = text.normalize('NFKC');
  const allergens: string[] = [];
  if (!NOT_ALLERGIC.test(t)) {
    const sentences = t.split(/(?<=[.!?।\n])\s*/u).filter(Boolean);
    const hit = (strong: RegExp[], weak: RegExp[]) =>
      sentences.some(
        (sn) =>
          strong.some((re) => re.test(sn)) ||
          (!QUESTION.test(sn) && weak.some((re) => re.test(sn))),
      );
    for (const [k, strong, weak] of CUES) {
      if (!hit(strong, weak)) continue;
      for (const a of k === 'nuts' ? ['tree_nut', 'peanut'] : [k])
        if (!allergens.includes(a)) allergens.push(a);
    }
  }
  let diet: TempDiet | null = null;
  for (const [d, re] of DIET_RULES) {
    if (re.test(t) && (diet === null || STRICTNESS[d] > STRICTNESS[diet])) diet = d;
  }
  // Vegan: vegetarian without dairy or egg (the catalogue records those two; not honey etc.).
  if (VEGAN.test(t)) {
    if (diet === null || STRICTNESS.veg > STRICTNESS[diet]) diet = 'veg';
    for (const a of ['dairy', 'egg']) if (!allergens.includes(a)) allergens.push(a);
  }
  return { allergens, diet };
}

/** The union of two restriction sets (restrictions only ever tighten within a conversation). */
export function mergeRestrictions(a: Restrictions, b: Restrictions): Restrictions {
  const diet =
    a.diet === null
      ? b.diet
      : b.diet === null || STRICTNESS[a.diet] >= STRICTNESS[b.diet]
        ? a.diet
        : b.diet;
  return { allergens: [...new Set([...a.allergens, ...b.allergens])], diet };
}

export const hasRestrictions = (r: Restrictions): boolean =>
  r.allergens.length > 0 || r.diet !== null;

const LABEL: Record<string, string> = { tree_nut: 'tree nuts' };
const allergenLabel = (a: string): string => LABEL[a] ?? a;

/** The fixed acknowledgement when a new restriction is noted (A1-04: no pretend protection). */
export function restrictionNotice(added: Restrictions, lang: 'en' | 'hinglish' | 'hindi'): string {
  const parts = [
    ...added.allergens.map(allergenLabel),
    ...(added.diet
      ? [
          added.diet === 'jain'
            ? 'Jain food only'
            : added.diet === 'veg'
              ? 'vegetarian only'
              : 'eggetarian only',
        ]
      : []),
  ].join(', ');
  const unrecorded = added.allergens.filter((a) => UNRECORDED.includes(a));
  const caveat = unrecorded.length
    ? ` The catalogue does not record ${unrecorded.map(allergenLabel).join(', ')}, so I can't confirm any dish is free of it and can't check out while it applies.`
    : '';
  if (lang === 'hindi')
    return `\n\n(इस बातचीत के लिए नोट किया: ${parts}। मैं इससे टकराने वाली डिश न दिखाऊँगा, न कार्ट में डालूँगा, न चेकआउट करूँगा। यह आपकी प्रोफ़ाइल में सेव नहीं है, इसलिए दूसरी बातचीत, ऐप और MCP क्लाइंट इसे नहीं जानते; हर ऑर्डर की सुरक्षा के लिए इसे Settings में जोड़ें।)`;
  if (lang === 'hinglish')
    return `\n\n(Is conversation ke liye note kiya: ${parts}. Iske khilaaf dish na dikhaunga, na cart mein daalunga, na checkout karunga. Yeh aapki profile mein save nahi hai, isliye doosri conversations, app aur MCP clients ise nahi jaante; har order ke liye Settings mein jodiye.${caveat})`;
  return `\n\n(Noted for this conversation: ${parts}. I won't show, add or check out dishes that conflict with it. It isn't saved in your profile, so other conversations, the rest of the app and MCP clients don't apply it; add it in Settings to protect every order.${caveat})`;
}
