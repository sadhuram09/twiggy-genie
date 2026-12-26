/**
 * M7B V-002: model replies must not contradict the catalogue's recorded allergens.
 *
 * The model sometimes writes an allergen-absence claim ("no recorded dairy", "dairy-free") about
 * a dish whose catalogue record lists that allergen. This module is deterministic: it finds such
 * claims in the reply and checks them against the allergen facts that trusted tool results
 * carried this turn (cart lines, search and menu results). A contradiction produces a correction
 * built only from those facts. It does not try to judge every sentence; it catches the
 * safety-relevant case of a recorded allergen being denied.
 */

export const ALLERGENS = [
  'dairy',
  'egg',
  'gluten',
  'peanut',
  'shellfish',
  'soy',
  'tree_nut',
] as const;
export type Allergen = (typeof ALLERGENS)[number];

/** Words a reply may use for each recorded allergen (English and common Hinglish). */
const TERMS: Record<Allergen, string> = {
  dairy: 'dairy|milk|lactose|doodh',
  egg: 'eggs?|anda',
  gluten: 'gluten|wheat',
  peanut: 'peanuts?|groundnuts?|moongphali',
  shellfish: 'shellfish|prawns?|shrimps?|crabs?',
  soy: 'soy|soya',
  tree_nut: 'tree[ _-]?nuts?|cashews?|almonds?|kaju|badam',
};

const LABEL: Record<Allergen, string> = {
  dairy: 'dairy',
  egg: 'egg',
  gluten: 'gluten',
  peanut: 'peanut',
  shellfish: 'shellfish',
  soy: 'soy',
  tree_nut: 'tree nuts',
};

function denialPatterns(terms: string): RegExp[] {
  const a = `(?:${terms})`;
  return [
    // "no recorded dairy", "no listed egg", "no dairy"
    new RegExp(String.raw`\bno\s+(?:recorded\s+|listed\s+|known\s+|added\s+)?${a}\b`, 'i'),
    // "dairy-free", "dairy free"
    new RegExp(String.raw`\b${a}[\s-]free\b`, 'i'),
    // "free of dairy", "free from dairy"
    new RegExp(String.raw`\bfree\s+(?:of|from)\s+(?:any\s+)?${a}\b`, 'i'),
    // "without dairy", "without any dairy"
    new RegExp(String.raw`\bwithout\s+(?:any\s+)?${a}\b`, 'i'),
    // "doesn't contain dairy", "does not have any egg", "contains no dairy"
    new RegExp(
      String.raw`\b(?:does\s*n[o']?t|do\s*n[o']?t|doesn't|don't)\s+(?:contain|have|include)\s+(?:any\s+)?${a}\b`,
      'i',
    ),
    new RegExp(String.raw`\bcontains?\s+no\s+${a}\b`, 'i'),
    // Hinglish: "bina dairy", "dairy nahi hai", "dairy nahin"
    new RegExp(String.raw`\bbina\s+${a}\b`, 'i'),
    new RegExp(String.raw`\b${a}\s+(?:nahi|nahin|nhi)\b`, 'i'),
  ];
}

const PATTERNS: Record<Allergen, RegExp[]> = Object.fromEntries(
  ALLERGENS.map((al) => [al, denialPatterns(TERMS[al])]),
) as Record<Allergen, RegExp[]>;

/** Allergens the text claims are absent (whatever dish it means). */
export function deniedAllergens(text: string): Allergen[] {
  return ALLERGENS.filter((al) => PATTERNS[al].some((re) => re.test(text)));
}

/** A dish and the allergens its catalogue record lists, as a trusted tool result reported it. */
export interface AllergenFact {
  name: string;
  allergens: string[];
}

/**
 * Collects every `{ name, recorded_allergens }` object in a trusted tool result (cart lines,
 * search results, menu dishes, preview lines) into `into`, keyed by lower-case name.
 */
export function collectAllergenFacts(data: unknown, into: Map<string, AllergenFact>): void {
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    if (typeof o['name'] === 'string' && Array.isArray(o['recorded_allergens'])) {
      const allergens = o['recorded_allergens'].filter((x): x is string => typeof x === 'string');
      into.set(o['name'].toLowerCase(), { name: o['name'], allergens });
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(data, 0);
}

export type CorrectionLang = 'en' | 'hinglish' | 'hindi';

/**
 * A deterministic correction when the reply denies an allergen that a dish in `facts` records,
 * or null. Dishes the reply names are checked first; when it names none, every known dish is.
 */
export function allergenCorrection(
  text: string,
  facts: ReadonlyMap<string, AllergenFact>,
  lang: CorrectionLang = 'en',
): string | null {
  const denied = deniedAllergens(text);
  if (denied.length === 0 || facts.size === 0) return null;
  const lower = text.toLowerCase();
  const all = [...facts.values()];
  const named = all.filter((f) => lower.includes(f.name.toLowerCase()));
  const pool = named.length > 0 ? named : all;
  const wrong = pool
    .map((f) => ({ f, hit: denied.filter((al) => f.allergens.includes(al)) }))
    .filter((x) => x.hit.length > 0)
    .slice(0, 4);
  if (wrong.length === 0) return null;
  const parts = wrong.map(
    ({ f }) => `${f.name}: ${f.allergens.map((al) => LABEL[al as Allergen] ?? al).join(', ')}`,
  );
  if (lang === 'hindi')
    return `\n\n(सुधार, कैटलॉग के अनुसार दर्ज एलर्जेन: ${parts.join('; ')}। ऊपर का एलर्जेन वाला कथन गलत था; कार्ड पर दिखी जानकारी देखें और संदेह हो तो रेस्टोरेंट से पूछें।)`;
  if (lang === 'hinglish')
    return `\n\n(Correction, catalogue mein recorded allergens: ${parts.join('; ')}. Upar allergen wali baat galat thi; cards par dikhi jaankari dekhiye aur shaq ho to restaurant se poochiye.)`;
  return `\n\n(Correction from the catalogue, recorded allergens: ${parts.join('; ')}. The allergen statement above was wrong; rely on the cards, and check with the restaurant if in doubt.)`;
}
