/**
 * M7B V-002: model replies must not contradict the catalogue's recorded allergens.
 *
 * The model sometimes writes an allergen-absence claim ("no recorded dairy", "dairy-free") about
 * a dish whose catalogue record lists that allergen. This module is deterministic: it finds such
 * claims in the reply and checks them against the allergen facts that trusted tool results
 * carried this turn (cart lines, search and menu results). A contradiction produces a correction
 * built only from those facts. It does not try to judge every sentence; it catches the
 * safety-relevant case of a recorded allergen being denied.
 *
 * A1-05: facts are keyed by the stable dish id (two dishes may share a name), Hindi statements
 * are recognised, and AllergenClaimGate holds the model's stream back one sentence so a denial
 * the catalogue does not back is replaced before it reaches the screen or speech, instead of
 * being corrected after it was already shown.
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
  dairy: 'dairy|milk|lactose|doodh|डेयरी|दूध',
  egg: 'eggs?|anda|अंडा|अंडे|अण्डा',
  gluten: 'gluten|wheat|ग्लूटेन|गेहूं|गेहूँ',
  peanut: 'peanuts?|groundnuts?|moongphali|मूंगफली|मूँगफली',
  shellfish: 'shellfish|prawns?|shrimps?|crabs?|झींगा',
  soy: 'soy|soya|सोया',
  tree_nut: 'tree[ _-]?nuts?|cashews?|almonds?|kaju|badam|काजू|बादाम',
};
/** Word boundaries that also work for Devanagari (\b is ASCII-only). */
const B0 = String.raw`(?<![\p{L}\p{M}\p{N}])`;
const B1 = String.raw`(?![\p{L}\p{M}\p{N}])`;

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
  const R = (src: string) => new RegExp(src, 'iu');
  return [
    // "no recorded dairy", "no listed egg", "no dairy"
    R(String.raw`${B0}no\s+(?:recorded\s+|listed\s+|known\s+|added\s+)?${a}${B1}`),
    // "dairy-free", "dairy free"
    R(String.raw`${B0}${a}[\s-]free${B1}`),
    // "free of dairy", "free from dairy"
    R(String.raw`${B0}free\s+(?:of|from)\s+(?:any\s+)?${a}${B1}`),
    // "without dairy", "without any dairy"
    R(String.raw`${B0}without\s+(?:any\s+)?${a}${B1}`),
    // "doesn't contain dairy", "does not have any egg", "contains no dairy"
    R(
      String.raw`${B0}(?:does\s*n[o']?t|do\s*n[o']?t|doesn't|don't)\s+(?:contain|have|include)\s+(?:any\s+)?${a}${B1}`,
    ),
    R(String.raw`${B0}contains?\s+no\s+${a}${B1}`),
    // Hinglish: "bina dairy", "dairy nahi hai", "dairy nahin"
    R(String.raw`${B0}bina\s+${a}${B1}`),
    R(String.raw`${B0}${a}\s+(?:nahi|nahin|nhi)${B1}`),
    // Hindi: "डेयरी नहीं है", "कोई दूध नहीं", "बिना दूध", "दूध-मुक्त", "दूध रहित", "दूध से मुक्त"
    R(String.raw`${B0}${a}\s*(?:नहीं|नही)${B1}`),
    R(String.raw`${B0}(?:बिना|बगैर)\s+${a}${B1}`),
    R(String.raw`${B0}${a}\s*(?:से\s*)?[-\s]?(?:मुक्त|रहित|फ्री)${B1}`),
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
  /** Stable dish id when the tool result carried one (A1-05: names are not unique). */
  id?: string;
  name: string;
  allergens: string[];
}

/** The key a fact is stored under: the dish id, or the lower-case name when there is none. */
export const factKey = (f: { id?: string; name: string }): string => f.id ?? f.name.toLowerCase();

/**
 * Collects every `{ name, recorded_allergens }` object in a trusted tool result (cart lines,
 * search results, menu dishes, preview lines) into `into`, keyed by dish id (A1-05), or by
 * lower-case name when the object carries no id.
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
      const rawId = typeof o['dish_id'] === 'string' ? o['dish_id'] : o['id'];
      const id = typeof rawId === 'string' && /^D[0-9]{4}$/.test(rawId) ? rawId : undefined;
      const fact: AllergenFact = id
        ? { id, name: o['name'], allergens }
        : { name: o['name'], allergens };
      into.set(factKey(fact), fact);
    }
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(data, 0);
}

export type CorrectionLang = 'en' | 'hinglish' | 'hindi';

/** Facts for the dishes the text names (every dish sharing a name); all facts when none is named. */
function namedFacts(text: string, facts: ReadonlyMap<string, AllergenFact>): AllergenFact[] {
  const lower = text.toLowerCase();
  return [...facts.values()].filter((f) => lower.includes(f.name.toLowerCase()));
}

/** Dishes (by id) whose record lists an allergen the text denies. */
function contradicted(
  text: string,
  denied: readonly Allergen[],
  facts: ReadonlyMap<string, AllergenFact>,
): AllergenFact[] {
  const named = namedFacts(text, facts);
  const pool = named.length > 0 ? named : [...facts.values()];
  return pool.filter((f) => denied.some((al) => f.allergens.includes(al))).slice(0, 4);
}

/** "Name: dairy" per dish; dishes sharing a name are told apart by their id. */
function describeFacts(
  list: readonly AllergenFact[],
  all: ReadonlyMap<string, AllergenFact>,
): string[] {
  const names = new Map<string, number>();
  for (const f of all.values())
    names.set(f.name.toLowerCase(), (names.get(f.name.toLowerCase()) ?? 0) + 1);
  return list.map((f) => {
    const which = (names.get(f.name.toLowerCase()) ?? 0) > 1 && f.id ? ` [${f.id}]` : '';
    const recorded = f.allergens.map((al) => LABEL[al as Allergen] ?? al).join(', ');
    return `${f.name}${which}: ${recorded || 'none recorded'}`;
  });
}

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
  const wrong = contradicted(text, denied, facts);
  if (wrong.length === 0) return null;
  const parts = describeFacts(wrong, facts);
  if (lang === 'hindi')
    return `\n\n(सुधार, कैटलॉग के अनुसार दर्ज एलर्जेन: ${parts.join('; ')}। ऊपर का एलर्जेन वाला कथन गलत था; कार्ड पर दिखी जानकारी देखें और संदेह हो तो रेस्टोरेंट से पूछें।)`;
  if (lang === 'hinglish')
    return `\n\n(Correction, catalogue mein recorded allergens: ${parts.join('; ')}. Upar allergen wali baat galat thi; cards par dikhi jaankari dekhiye aur shaq ho to restaurant se poochiye.)`;
  return `\n\n(Correction from the catalogue, recorded allergens: ${parts.join('; ')}. The allergen statement above was wrong; rely on the cards, and check with the restaurant if in doubt.)`;
}

const QUALIFIED = /recorded|listed|catalogue|catalog|record|दर्ज/i;

/**
 * A1-05: holds the model's streamed text back by one sentence and replaces any sentence that
 * claims an allergen is absent unless the catalogue backs it: the sentence names a dish, says
 * "recorded" (or "listed"), and no dish of that name records the allergen. A contradicted claim
 * is replaced by the catalogue's recorded allergens; an unchecked one by a fixed caveat. Questions
 * pass ("is it dairy-free?"). Only what passes ever reaches the screen, speech or history.
 */
export class AllergenClaimGate {
  #buf = '';
  #noted = false;
  /** Sentences replaced this turn (for logging). */
  removed = 0;
  /** True when a removed sentence contradicted a recorded allergen. */
  contradicted = false;

  constructor(
    private readonly facts: () => ReadonlyMap<string, AllergenFact>,
    private readonly lang: CorrectionLang,
  ) {}

  /** Adds streamed text; returns the complete sentences that may be shown now. */
  push(delta: string): string {
    this.#buf += delta;
    const cut = lastBoundary(this.#buf);
    if (cut <= 0) return '';
    const done = this.#buf.slice(0, cut);
    this.#buf = this.#buf.slice(cut);
    return this.#filter(done);
  }

  /** The rest of the stream (at its end). */
  flush(): string {
    const rest = this.#buf;
    this.#buf = '';
    return rest ? this.#filter(rest) : '';
  }

  #filter(chunk: string): string {
    if (deniedAllergens(chunk).length === 0) return chunk;
    return splitSentences(chunk)
      .map((sentence) => this.#check(sentence))
      .join('');
  }

  #check(sentence: string): string {
    const denied = deniedAllergens(sentence);
    if (denied.length === 0 || /\?\s*$/.test(sentence.trim())) return sentence;
    const facts = this.facts();
    const named = namedFacts(sentence, facts);
    const wrong = contradicted(sentence, denied, facts);
    if (wrong.length === 0 && named.length > 0 && QUALIFIED.test(sentence)) return sentence;
    this.removed++;
    const end = /\n+$/.exec(sentence)?.[0] ?? ' ';
    if (wrong.length > 0) {
      this.contradicted = true;
      return replacement(this.lang, describeFacts(wrong, facts)) + end;
    }
    if (this.#noted) return '';
    this.#noted = true;
    return replacement(this.lang, null) + end;
  }
}

/** Index just after the last sentence end (". ", "! ", "? ", "। " or a newline), or 0. */
function lastBoundary(text: string): number {
  let cut = 0;
  for (const m of text.matchAll(/[.!?।]+["')\]*_]*\s+|\n+/g)) cut = m.index + m[0].length;
  return cut;
}

function splitSentences(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (const m of text.matchAll(/[.!?।]+["')\]*_]*\s+|\n+/g)) {
    out.push(text.slice(from, m.index + m[0].length));
    from = m.index + m[0].length;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

function replacement(lang: CorrectionLang, parts: string[] | null): string {
  if (parts) {
    if (lang === 'hindi')
      return `(सुधार, कैटलॉग के अनुसार दर्ज एलर्जेन: ${parts.join('; ')}। एक गलत एलर्जेन कथन हटाया गया; संदेह हो तो रेस्टोरेंट से पूछें।)`;
    if (lang === 'hinglish')
      return `(Correction, catalogue mein recorded allergens: ${parts.join('; ')}. Ek galat allergen statement hataya gaya; shaq ho to restaurant se poochiye.)`;
    return `(Correction from the catalogue, recorded allergens: ${parts.join('; ')}. A wrong allergen statement was removed; check with the restaurant if in doubt.)`;
  }
  if (lang === 'hindi')
    return '(एक एलर्जेन कथन हटाया गया जिसे कैटलॉग से जाँचा नहीं जा सका। हर डिश कार्ड पर दर्ज एलर्जेन दिखते हैं; दर्ज न होना गारंटी नहीं है।)';
  if (lang === 'hinglish')
    return '(Ek allergen statement hataya gaya jo catalogue se check nahi ho saka. Har dish card par recorded allergens dikhte hain; record na hona guarantee nahi hai.)';
  return "(An allergen statement Genie couldn't check against the catalogue was removed. Each dish card shows its recorded allergens; a missing record is not a guarantee.)";
}
