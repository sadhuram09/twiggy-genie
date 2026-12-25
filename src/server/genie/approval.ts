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
export type PendingKind = 'final_order' | 'approvals' | 'cancel_order' | 'replace_cart';

const words = (s: string): ReadonlySet<string> => new Set(s.trim().split(/\s+/));

const FILLER = words('please pls plz thanks thank you ji kindly now just abhi bas');
/** Every token of an approving reply must come from this set ... */
const APPROVE_TOKENS = words(`
  yes yeah yep yup yess sure ok okay k confirm confirmed approve approved proceed go ahead
  place the my it this order do i that is fine good correct right looks all set absolutely
  definitely haan han ha haanji theek thik hai kar karo de kardo bilkul chalega chalo sahi
  confirmed hua`);
/** ... and at least one of these must be present. */
const AFFIRM_CORE = words(`
  yes yeah yep yup yess sure ok okay k confirm confirmed approve approved proceed go place do
  correct fine absolutely definitely haan han ha haanji theek thik karo kardo bilkul chalega`);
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
  const all = tokens(raw).filter((w) => !FILLER.has(w));
  const isCancel = pending === 'cancel_order';
  // For a pending cancellation, "cancel" is the action being approved, not a refusal.
  const negations = all.filter((w) => NEGATION.has(w) && !(isCancel && CANCEL_WORDS.has(w)));
  const changes = all.filter((w) => CHANGE.has(w));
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
  const allowed = (w: string) => APPROVE_TOKENS.has(w) || (isCancel && CANCEL_WORDS.has(w));
  const core = (w: string) => AFFIRM_CORE.has(w) || (isCancel && CANCEL_WORDS.has(w));
  const approves = all.length > 0 && all.length <= 8 && all.every(allowed) && all.some(core);
  return approves ? 'approve' : 'other';
}

/**
 * A spending limit the user stated in their own words ("under 300", "budget ₹500", "300 max").
 * Returns whole rupees, or null. Only user text is parsed; model output never sets a limit.
 */
export function extractSpendingLimit(text: string): number | null {
  const t = text.toLowerCase().replace(/(\d),(\d)/g, '$1$2');
  const cur = String.raw`(?:rs\.?|inr|₹|rupees?)?\s*`;
  // Not a money amount: "under 30 minutes", "within 5 km", "for 4 people".
  const notMoney = String.raw`(?!\s*(?:min|mins|minutes?|hrs?|hours?|km|kms|kilomet\w*|people|persons?|%|stars?|pcs|pieces?|plates?)\b)`;
  const patterns = [
    // Hinglish: "300 ke andar", "300 se kam", "₹300 tak", "500 se zyada nahi".
    new RegExp(
      String.raw`${cur}(\d{2,6})\s*(?:rs\.?|rupees?|rupaye|rupay|inr)?\s*(?:ke andar|ke under|ke neeche|ke niche|se kam|se neeche|se niche|tak|se zyada nahi|se jyada nahi|max)\b`,
    ),
    new RegExp(
      String.raw`\b(?:under|below|less than|within|max(?:imum)?|up ?to|not more than|no more than|budget(?: of| is)?|at most|cap(?: of)?)\s*(?:of\s*)?${cur}(\d{2,6})\b${notMoney}`,
    ),
    new RegExp(
      String.raw`${cur}(\d{2,6})\s*(?:rs|rupees|inr)?\s*(?:max|maximum|budget|or less|tops)\b`,
    ),
  ];
  for (const re of patterns) {
    const m = re.exec(t);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 10 && n <= 100_000) return n;
    }
  }
  return null;
}
