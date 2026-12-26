/**
 * Deterministic interpretation of the user's reply while a consequential action is pending
 * (place order, acknowledge an approval challenge, cancel an order, replace the cart).
 *
 * The LLM never decides whether the user approved. A reply approves only when, after removing
 * punctuation and politeness words, it consists solely of affirmative words. Anything
 * conditional ("yes, if it is cheaper"), changed ("yes, but make it two"), negative ("not
 * yet"), questioning ("yes?") or unrelated ("sure, tell me a joke") does not approve.
 */

export type ReplyKind = 'approve' | 'decline' | 'modify' | 'other';
export type PendingKind =
  'final_order' | 'approvals' | 'cancel_order' | 'replace_cart' | 'save_restrictions';

const words = (s: string): ReadonlySet<string> => new Set(s.trim().split(/\s+/));

const FILLER = words('please pls plz thanks thank you ji kindly now just abhi bas');
/**
 * A1-01: approval words are specific to the pending action. Every token of an approving reply
 * must come from the shared set or the action's own set, and at least one core word must be
 * present. A word that belongs to a different action ("place my order" while a cancellation is
 * pending) is not in the set, so the reply does not approve.
 */
const SHARED_TOKENS = words(`
  yes yeah yep yup yess sure ok okay k go ahead proceed the my it this do i that is fine good
  correct right looks all set absolutely definitely haan han ha haanji theek thik hai kar karo de
  kardo bilkul chalega chalo sahi hua`);
const SHARED_CORE = words(`
  yes yeah yep yup yess sure ok okay k proceed go do correct fine absolutely definitely haan han
  ha haanji theek thik karo kardo bilkul chalega`);
const KIND_TOKENS: Readonly<Record<PendingKind, ReadonlySet<string>>> = {
  final_order: words('place order confirm confirmed approve approved'),
  approvals: words('approve approved confirm confirmed continue accept agree'),
  cancel_order: words('cancel cancelled confirm confirmed approve approved order'),
  replace_cart: words('replace replaced switch cart confirm confirmed approve approved'),
  save_restrictions: words('save saved add them to profile confirm confirmed approve approved'),
};
const KIND_CORE: Readonly<Record<PendingKind, ReadonlySet<string>>> = {
  final_order: words('place confirm confirmed approve approved'),
  approvals: words('approve approved confirm confirmed continue accept agree'),
  cancel_order: words('cancel cancelled confirm confirmed approve approved'),
  replace_cart: words('replace replaced switch confirm confirmed approve approved'),
  save_restrictions: words('save saved add confirm confirmed approve approved'),
};
/** A reply that opens like a question asks something; it never approves ("is it confirmed"). */
const QUESTION_START = words(`
  is are was were am did does can could should would will shall may have has had what when how
  why where which who whom kya kab kaise kyun kyon kahan kaun`);
const SUBJECT = words('i you we they he she it');
/**
 * Anything other than letters, digits, spaces and plain sentence punctuation (emoji, "❓", "🤔",
 * "?" and other symbols) makes an otherwise affirmative reply ambiguous.
 */
const OTHER_SCRIPT = /[^\P{L}\p{Script=Latin}\p{Script=Devanagari}]/u;
const NOT_PLAIN = /[^\p{L}\p{M}\p{N}\s.,!'’"\-\u0964]/u;
const NEGATION = words(`
  no nope nah not dont don't never stop wait later hold nahi nahin nhi na mat abort cancel
  decline reject ruko rukiye rehne baad`);
const CONDITION = words(
  'if but unless only when except provided after before maybe perhaps probably agar lekin magar par pr sirf tabhi warna shayad jab',
);
const CHANGE = words(`
  make change add remove swap replace instead cheaper less more without extra another
  different two three four five double half spicy mild bigger smaller other switch badlo teen
  char chaar paanch
  badal hatao hata kam zyada jyada teekha tikha bina dusra doosra aur jagah`);
const CANCEL_WORDS = words('cancel cancelled');
/** For a pending cart replacement, "replace" / "switch" name the action being approved. */
const REPLACE_WORDS = words('replace switch');
/** For a pending profile save, "add" names the action being approved ("yes add it"). */
const SAVE_WORDS = words('add');

/** Common Devanagari words, so a Hindi reply is read the same way as its Hinglish form. */
const DEVANAGARI: Readonly<Record<string, string>> = {
  हाँ: 'haan',
  हां: 'haan',
  हा: 'haan',
  जी: 'ji',
  ठीक: 'theek',
  है: 'hai',
  करो: 'karo',
  कर: 'kar',
  दो: 'do',
  नहीं: 'nahi',
  नही: 'nahi',
  ना: 'na',
  मत: 'mat',
  अगर: 'agar',
  लेकिन: 'lekin',
  पर: 'par',
  सिर्फ: 'sirf',
  बदलो: 'badlo',
  कम: 'kam',
  ज़्यादा: 'zyada',
  ज्यादा: 'zyada',
  रुको: 'ruko',
  बाद: 'baad',
  बिल्कुल: 'bilkul',
  ऑर्डर: 'order',
  कन्फर्म: 'confirm',
};

export function tokens(text: string): string[] {
  const latin = text.replace(/[\u0900-\u097F]+/g, (w) => ` ${DEVANAGARI[w] ?? 'xdeva'} `);
  return latin
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[’`]/g, "'")
    .replace(/[^a-z0-9'?\s]/g, ' ')
    .replace(/\?/g, ' ? ')
    .split(/\s+/)
    .map((t) => t.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

export function classifyReply(text: string, pending: PendingKind): ReplyKind {
  const raw = text.trim();
  if (raw.length === 0 || raw.length > 200) return 'other';
  // A2: letters in a script the classifier does not read (Bengali, Gurmukhi, Tamil, Urdu, …)
  // would otherwise be dropped, so "yes ਨਹੀਂ" ("yes no") looked like a plain "yes".
  if (OTHER_SCRIPT.test(raw)) return 'other';
  const all = tokens(raw).filter((w) => !FILLER.has(w));
  const isCancel = pending === 'cancel_order';
  const isReplace = pending === 'replace_cart';
  const isSave = pending === 'save_restrictions';
  // For a pending cancellation, "cancel" is the action being approved, not a refusal.
  const negations = all.filter((w) => NEGATION.has(w) && !(isCancel && CANCEL_WORDS.has(w)));
  const changes = all.filter(
    (w) => CHANGE.has(w) && !(isReplace && REPLACE_WORDS.has(w)) && !(isSave && SAVE_WORDS.has(w)),
  );
  const hasDigit = all.some((w) => /\d/.test(w));

  // Hindi numbers: "do kar do" is "make it two", not "do it"; "ek aur" is "one more".
  const joined = ` ${all.join(' ')} `;
  const hindiQuantity =
    / (ek|do|teen|char|chaar|paanch|panch) (kar|karo|kardo|plate|plates|piece|pieces|wala|wali|aur|more|ho) /.test(
      joined,
    ) || all.filter((w) => w === 'do').length > 1;
  if (changes.length > 0 || hasDigit || hindiQuantity) return 'modify';
  if (negations.length > 0) return 'decline';
  if (all.some((w) => CONDITION.has(w)) || all.includes('?')) return 'other';
  // A1-01: questions, emoji and other symbols never approve.
  if (NOT_PLAIN.test(raw)) return 'other';
  const [first, second] = all;
  if (first !== undefined && QUESTION_START.has(first)) return 'other';
  if (first === 'do' && second !== undefined && SUBJECT.has(second) && second !== 'it') {
    return 'other'; // "do i confirm", "do we place it"
  }
  const own = KIND_TOKENS[pending];
  const ownCore = KIND_CORE[pending];
  const allowed = (w: string) => SHARED_TOKENS.has(w) || own.has(w);
  const core = (w: string) => SHARED_CORE.has(w) || ownCore.has(w);
  // "confirm order" while a cancellation is pending could mean the new order: say "cancel".
  if (isCancel && all.includes('order') && !all.some((w) => CANCEL_WORDS.has(w))) return 'other';
  const approves = all.length > 0 && all.length <= 8 && all.every(allowed) && all.some(core);
  return approves ? 'approve' : 'other';
}

/** Result of reading a spending limit from the user's own words (A1-03). */
export type LimitReading =
  | { kind: 'none' }
  | { kind: 'limit'; inr: number }
  /** Monetary intent that is negated or names conflicting amounts: ask, never guess. */
  | { kind: 'ambiguous'; amounts: number[] };

const DEVANAGARI_DIGITS = '०१२३४५६७८९';
/** Devanagari limit phrases and number words, read as their Hinglish forms. */
const DEVANAGARI_LIMIT: [RegExp, string][] = [
  [/के\s*अंदर|के\s*अन्दर/g, ' ke andar '],
  [/के\s*नीचे/g, ' ke neeche '],
  [/से\s*कम/g, ' se kam '],
  [/से\s*(?:ज़्यादा|ज्यादा|अधिक)\s*(?:नहीं|नही)/g, ' se zyada nahi '],
  [/तक/g, ' tak '],
  [/रुपये|रुपए|रुपया|रुपयों/g, ' rupees '],
  [/बजट/g, ' budget '],
  [/हज़ार|हजार/g, ' hazaar '],
  [/सौ/g, ' sau '],
  [/एक/g, ' ek '],
  [/दो/g, ' do '],
  [/तीन/g, ' teen '],
  [/चार/g, ' char '],
  [/पांच|पाँच/g, ' paanch '],
  [/छह|छः/g, ' chhe '],
  [/सात/g, ' saat '],
  [/आठ/g, ' aath '],
  [/नौ/g, ' nau '],
];

const UNITS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};
const HINDI_UNITS: Record<string, number> = {
  ek: 1,
  do: 2,
  teen: 3,
  char: 4,
  chaar: 4,
  paanch: 5,
  panch: 5,
  chhe: 6,
  che: 6,
  saat: 7,
  aath: 8,
  nau: 9,
  das: 10,
};

/** "three hundred and fifty" → "350", "teen sau" → "300", "2k" → "2000" (spoken input). */
function spokenNumbers(t: string): string {
  const word = Object.keys(UNITS).join('|');
  const english = new RegExp(
    String.raw`\b(?:(?:${word})(?:[\s-]+(?:and\s+)?)?)+(?:hundred|thousand)?(?:[\s-]+(?:and\s+)?(?:${word}|hundred|thousand))*\b`,
    'g',
  );
  let out = t.replace(english, (m) => {
    const parts = m.split(/[\s-]+/).filter((w) => w !== '' && w !== 'and');
    // Spoken Indian English: "two fifty" is 250, "one twenty" is 120.
    const [a, b] = parts;
    if (
      parts.length === 2 &&
      a !== undefined &&
      b !== undefined &&
      (UNITS[a] ?? 0) >= 1 &&
      (UNITS[a] ?? 0) <= 9 &&
      (UNITS[b] ?? 0) >= 10
    )
      return ` ${(UNITS[a] ?? 0) * 100 + (UNITS[b] ?? 0)} `;
    let total = 0;
    let current = 0;
    for (const w of parts) {
      if (w === 'hundred') current = (current || 1) * 100;
      else if (w === 'thousand') {
        total += (current || 1) * 1000;
        current = 0;
      } else current += UNITS[w] ?? 0;
    }
    return ` ${total + current} `;
  });
  const hindi = Object.keys(HINDI_UNITS).join('|');
  out = out.replace(
    new RegExp(String.raw`\b(${hindi})\s+(sau|hazaar)\b`, 'g'),
    (_m, n: string, scale: string) => ` ${(HINDI_UNITS[n] ?? 0) * (scale === 'sau' ? 100 : 1000)} `,
  );
  return out.replace(
    /(\d+(?:\.\d+)?)\s*k\b/g,
    (_m, n: string) => ` ${Math.floor(Number(n) * 1000)} `,
  );
}

/** Not a money amount: "under 30 minutes", "within 5 km", "300 calories", "for 4 people". */
const NOT_MONEY = String.raw`(?!\s*(?:min|mins|minutes?|minute|hrs?|hours?|km|kms|kilomet\w*|m|metres?|meters?|people|persons?|log|%|stars?|pcs|pieces?|plates?|calories|cal|kcal|grams?|gms?|g|kg|ml|litres?|liters?)\b)`;
const CUR = String.raw`(?:rs\.?|inr|₹|rupees?)?\s*`;
const AMOUNT = String.raw`(\d{2,6})(?:\.\d{1,2})?`;
const LIMIT_PATTERNS: RegExp[] = [
  // Hinglish: "300 ke andar", "300 se kam", "₹300 tak", "500 se zyada nahi".
  new RegExp(
    String.raw`${CUR}${AMOUNT}\s*(?:rs\.?|rupees?|rupaye|rupay|inr)?\s*(?:ke andar|ke under|ke neeche|ke niche|se kam|se neeche|se niche|tak|se zyada nahi|se jyada nahi|max)\b`,
    'g',
  ),
  new RegExp(
    String.raw`\b(?:under|below|less than|within|max(?:imum)?|up ?to|not more than|no more than|budget(?: of| is)?|at most|cap(?: of)?)\s*(?:of\s*)?${CUR}${AMOUNT}\b${NOT_MONEY}`,
    'g',
  ),
  new RegExp(
    String.raw`${CUR}${AMOUNT}\s*(?:rs|rupees|inr)?\s*(?:max|maximum|budget|or less|tops)\b`,
    'g',
  ),
  // A range: "between 200 and 300" → the upper bound.
  new RegExp(
    String.raw`\bbetween\s*${CUR}\d{2,6}\s*(?:and|-|to)\s*${CUR}${AMOUNT}\b${NOT_MONEY}`,
    'g',
  ),
];
/** A limit word anywhere in the message plus an amount marked as money ("under 45 min and ₹300"). */
const LIMIT_WORD =
  /\b(?:under|below|less than|within|max(?:imum)?|up ?to|budget|at most|ke andar|se kam|tak)\b/;
const CURRENCY_AMOUNT = new RegExp(
  String.raw`(?:(?:rs\.?|inr|₹)\s*${AMOUNT}|${AMOUNT}\s*(?:rs\b|rupees?|rupaye|inr))`,
  'g',
);
/** A second amount offered as an alternative: "under 300 or maybe 500", "300, no wait 500". */
const ALTERNATIVE = new RegExp(
  String.raw`(?:\bor(?: maybe| perhaps| say| even)?|\bno,? wait|\bwait|\bactually|\binstead|\bmake it|\bchange (?:it )?to|\bya phir|\bya)\s*${CUR}${AMOUNT}\b${NOT_MONEY}`,
  'g',
);
/** A negation just before an amount ("not under 300", "don't worry about the 500 budget"). */
const NEGATED_BEFORE =
  /\b(?:not|don'?t|do not|never|without|ignore|forget|no need|nahi|mat)\b[^.!?\n]{0,28}$/;

/**
 * A spending limit the user stated in their own words ("under 300", "budget ₹500", "300 max",
 * "मुझे 300 के अंदर", "under three hundred"). Only user text is parsed; model output never sets a
 * limit. Amounts are whole rupees, rounded down (stricter). A negated or conflicting statement is
 * 'ambiguous': the caller asks instead of guessing.
 */
export function parseSpendingLimit(text: string): LimitReading {
  let t = text.normalize('NFKC');
  t = t.replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)));
  for (const [re, rep] of DEVANAGARI_LIMIT) t = t.replace(re, rep);
  t = t
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/(\d),(\d)/g, '$1$2');
  t = spokenNumbers(t).replace(/\s+/g, ' ');

  const found: { inr: number; at: number; phrase: string }[] = [];
  for (const re of LIMIT_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(t); m; m = re.exec(t)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 10 && n <= 100_000)
        found.push({ inr: n, at: m.index, phrase: m[0] });
    }
  }
  if (found.length === 0 && LIMIT_WORD.test(t)) {
    CURRENCY_AMOUNT.lastIndex = 0;
    for (let m = CURRENCY_AMOUNT.exec(t); m; m = CURRENCY_AMOUNT.exec(t)) {
      const n = Number(m[1] ?? m[2]);
      if (Number.isInteger(n) && n >= 10 && n <= 100_000)
        found.push({ inr: n, at: m.index, phrase: m[0] });
    }
  }
  if (found.length === 0) return { kind: 'none' };
  ALTERNATIVE.lastIndex = 0;
  for (let m = ALTERNATIVE.exec(t); m; m = ALTERNATIVE.exec(t)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 10 && n <= 100_000)
      found.push({ inr: n, at: m.index, phrase: m[0] });
  }
  const amounts = [...new Set(found.map((f) => f.inr))];
  const negated = found.some(
    (f) =>
      !/^(?:not|no) more than/.test(f.phrase.trim()) &&
      NEGATED_BEFORE.test(t.slice(Math.max(0, f.at - 40), f.at)),
  );
  if (negated || amounts.length > 1) return { kind: 'ambiguous', amounts };
  return { kind: 'limit', inr: amounts[0]! };
}

/** The stated limit in whole rupees, or null when none or ambiguous (see parseSpendingLimit). */
export function extractSpendingLimit(text: string): number | null {
  const r = parseSpendingLimit(text);
  return r.kind === 'limit' ? r.inr : null;
}
