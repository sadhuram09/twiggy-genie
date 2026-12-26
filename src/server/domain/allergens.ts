import type { AllergenToken, Dish } from './types.js';
import { ALLERGEN_TOKENS, isAllergenToken } from './types.js';

/**
 * Allergen normalisation and matching.
 *
 * Facts vs. supplements:
 *  - The dataset's seven tokens (dairy, egg, gluten, peanut, shellfish, soy, tree_nut) are the
 *    only recorded allergen facts. A dish conflicts when its recorded set intersects the user's.
 *  - Supplementary deterministic rules (kept separate and labelled by `source`):
 *      `veg_type`      an egg allergy also excludes dishes whose veg_type is "egg"
 *      `name_keyword`  untracked allergens (e.g. fish) and every literal user term are matched
 *                      against dish names with whole-word rules. This only ever blocks more.
 *  - Absence of a recorded allergen is NOT a safety guarantee.
 *
 * Every user allergen therefore lands in exactly one of three classes per dish:
 *   confirmed conflict      recorded token, or a supplementary rule matched   → ALLERGEN_CONFLICT
 *   no recorded conflict    tracked token, not recorded on this dish          → allowed (caveat:
 *                           the dataset's lists may be incomplete; no cross-contact data)
 *   unverifiable            untracked allergen (fish, sesame, mustard, or any unrecognised
 *                           term) with no name match: a missing keyword proves nothing
 *                                                                              → ALLERGEN_UNVERIFIABLE
 * ALLERGEN_UNVERIFIABLE is a hard block for cart and checkout, exactly like a conflict; no
 * approval or acknowledgement can override it (decision D49).
 */

export class AllergenInputError extends Error {
  override readonly name = 'AllergenInputError';
}

/** Aliases a user may type → recorded tokens (R01 §4 table, reviewed). */
const ALIASES: Readonly<Record<string, readonly AllergenToken[]>> = {
  dairy: ['dairy'],
  milk: ['dairy'],
  milk_products: ['dairy'],
  lactose: ['dairy'],
  lactose_intolerance: ['dairy'],
  paneer: ['dairy'],
  cheese: ['dairy'],
  curd: ['dairy'],
  dahi: ['dairy'],
  yogurt: ['dairy'],
  yoghurt: ['dairy'],
  ghee: ['dairy'],
  butter: ['dairy'],
  cream: ['dairy'],
  // M7A Hindi names of dairy products.
  khoya: ['dairy'],
  khoa: ['dairy'],
  mawa: ['dairy'],
  malai: ['dairy'],
  doodh: ['dairy'],
  chhena: ['dairy'],
  makhan: ['dairy'],
  gluten: ['gluten'],
  wheat: ['gluten'],
  maida: ['gluten'],
  atta: ['gluten'],
  rava: ['gluten'],
  sooji: ['gluten'],
  suji: ['gluten'],
  semolina: ['gluten'],
  coeliac: ['gluten'],
  celiac: ['gluten'],
  soy: ['soy'],
  soya: ['soy'],
  soybean: ['soy'],
  soybeans: ['soy'],
  tofu: ['soy'],
  peanut: ['peanut'],
  peanuts: ['peanut'],
  groundnut: ['peanut'],
  groundnuts: ['peanut'],
  moongphali: ['peanut'],
  mungfali: ['peanut'],
  moongfali: ['peanut'],
  tree_nut: ['tree_nut'],
  tree_nuts: ['tree_nut'],
  treenut: ['tree_nut'],
  treenuts: ['tree_nut'],
  cashew: ['tree_nut'],
  cashews: ['tree_nut'],
  kaju: ['tree_nut'],
  almond: ['tree_nut'],
  almonds: ['tree_nut'],
  badam: ['tree_nut'],
  akhrot: ['tree_nut'],
  pista: ['tree_nut'],
  pistachio: ['tree_nut'],
  pistachios: ['tree_nut'],
  walnut: ['tree_nut'],
  walnuts: ['tree_nut'],
  hazelnut: ['tree_nut'],
  hazelnuts: ['tree_nut'],
  // Unspecified "nuts" covers both groups (conservative; the agent should ask which).
  nut: ['peanut', 'tree_nut'],
  nuts: ['peanut', 'tree_nut'],
  shellfish: ['shellfish'],
  prawn: ['shellfish'],
  prawns: ['shellfish'],
  shrimp: ['shellfish'],
  shrimps: ['shellfish'],
  crab: ['shellfish'],
  crabs: ['shellfish'],
  lobster: ['shellfish'],
  lobsters: ['shellfish'],
  seafood: ['shellfish'],
  jhinga: ['shellfish'],
  jheenga: ['shellfish'],
  egg: ['egg'],
  eggs: ['egg'],
  anda: ['egg'],
  ande: ['egg'],
  // A1-13: common multi-word and "-free" spellings, which were unrecognised (and so blocked
  // every dish as unverifiable). Each maps to the same recorded token the plain word does.
  soy_bean: ['soy'],
  soy_beans: ['soy'],
  soya_bean: ['soy'],
  soya_beans: ['soy'],
  shell_fish: ['shellfish'],
  crustacean: ['shellfish'],
  crustaceans: ['shellfish'],
  cashew_nut: ['tree_nut'],
  cashew_nuts: ['tree_nut'],
  dairy_free: ['dairy'],
  lactose_free: ['dairy'],
  milk_free: ['dairy'],
  gluten_free: ['gluten'],
  wheat_free: ['gluten'],
  egg_free: ['egg'],
  soy_free: ['soy'],
  peanut_free: ['peanut'],
  nut_free: ['peanut', 'tree_nut'],
};

/** Allergens the dataset does not record, with reviewed dish-name keywords. */
const UNTRACKED_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  fish: [
    'fish',
    'surmai',
    'pomfret',
    'bangda',
    'rawas',
    'tuna',
    'salmon',
    'sardine',
    'mackerel',
    'anchovy',
    'basa',
    'seer',
    'rohu',
    'katla',
    'hilsa',
  ],
  sesame: ['sesame', 'til', 'gingelly'],
  mustard: ['mustard', 'sarson'],
};

/** User terms that imply an untracked allergen in addition to (or instead of) tokens. */
const UNTRACKED_ALIASES: Readonly<Record<string, string>> = {
  fish: 'fish',
  seafood: 'fish',
  sesame: 'sesame',
  sesame_seed: 'sesame',
  sesame_seeds: 'sesame',
  til: 'sesame',
  mustard: 'mustard',
};

export interface UntrackedAllergen {
  /** Canonical term, e.g. "fish", or the user's own normalised term if unrecognised. */
  readonly term: string;
  /** Whole-word dish-name keywords that block a dish for this allergen. */
  readonly keywords: readonly string[];
  /** true when the term is in the reviewed keyword table; false for unrecognised input. */
  readonly recognised: boolean;
}

export interface NormalizedAllergens {
  /** Recorded tokens the user must avoid (sorted, unique). */
  readonly tracked: readonly AllergenToken[];
  /** Allergens the dataset cannot verify (sorted by term). */
  readonly untracked: readonly UntrackedAllergen[];
  /** Each user input after normalisation (sorted, unique); also matched literally against names. */
  readonly terms: readonly string[];
}

export const EMPTY_ALLERGENS: NormalizedAllergens = { tracked: [], untracked: [], terms: [] };

export const MAX_ALLERGEN_TERMS = 20;
const TERM_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

/** Lowercase, trim, collapse whitespace and hyphens to "_". Throws on unusable input. */
export function normalizeAllergenTerm(raw: string): string {
  const term = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (!TERM_PATTERN.test(term)) {
    throw new AllergenInputError('allergen terms must be 1-40 letters, digits, spaces or hyphens');
  }
  return term;
}

export function normalizeAllergens(inputs: readonly string[]): NormalizedAllergens {
  if (inputs.length > MAX_ALLERGEN_TERMS) {
    throw new AllergenInputError(`at most ${MAX_ALLERGEN_TERMS} allergens are supported`);
  }
  const tracked = new Set<AllergenToken>();
  const untracked = new Map<string, UntrackedAllergen>();
  const terms = new Set<string>();

  for (const raw of inputs) {
    const term = normalizeAllergenTerm(raw);
    terms.add(term);
    const tokens = ALIASES[term];
    if (tokens) tokens.forEach((t) => tracked.add(t));
    const untrackedTerm = UNTRACKED_ALIASES[term];
    if (untrackedTerm) {
      untracked.set(untrackedTerm, {
        term: untrackedTerm,
        keywords: UNTRACKED_KEYWORDS[untrackedTerm] ?? [untrackedTerm],
        recognised: true,
      });
    }
    if (!tokens && !untrackedTerm) {
      // Unknown allergen: never dropped. Kept as untracked and matched literally against names.
      untracked.set(term, { term, keywords: [term.replace(/_/g, ' ')], recognised: false });
    }
  }
  return {
    tracked: [...tracked].sort(),
    untracked: [...untracked.values()].sort((a, b) => a.term.localeCompare(b.term)),
    terms: [...terms].sort(),
  };
}

/** Merges extra per-request exclusions into a profile's allergens (can only add). */
export function mergeAllergens(
  base: NormalizedAllergens,
  extraInputs: readonly string[],
): NormalizedAllergens {
  if (extraInputs.length === 0) return base;
  return normalizeAllergens([...base.terms, ...extraInputs]);
}

export type AllergenSource = 'recorded' | 'veg_type' | 'name_keyword';

export interface AllergenConflict {
  readonly code: 'ALLERGEN_CONFLICT';
  readonly allergen: string;
  readonly source: AllergenSource;
  readonly message: string;
}

/** An untracked allergen the dataset cannot verify for this dish (no name match found). */
export interface AllergenUnverifiable {
  readonly code: 'ALLERGEN_UNVERIFIABLE';
  readonly allergen: string;
  readonly source: 'untracked';
  readonly message: string;
}

export interface AllergenAdvisory {
  readonly code: 'PEANUT_TREE_NUT_NOTE';
  readonly allergen: string;
  readonly message: string;
}

export interface AllergenCheck {
  readonly conflicts: readonly AllergenConflict[];
  /** Untracked allergens without a confirmed conflict: safety cannot be established. */
  readonly unverifiable: readonly AllergenUnverifiable[];
  readonly advisories: readonly AllergenAdvisory[];
}

// Compiled whole-word patterns, cached (keywords come from fixed tables or bounded user input).
const KEYWORD_RE = new Map<string, RegExp>();
const KEYWORD_RE_MAX = 1_000;

const nameMatches = (dishName: string, keyword: string): boolean => {
  let re = KEYWORD_RE.get(keyword);
  if (!re) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[ _]+/g, '[\\s_-]+');
    re = new RegExp(`(^|[^a-z0-9])${escaped}(e?s)?($|[^a-z0-9])`, 'i');
    if (KEYWORD_RE.size >= KEYWORD_RE_MAX) KEYWORD_RE.clear();
    KEYWORD_RE.set(keyword, re);
  }
  return re.test(dishName);
};

export function checkAllergens(
  allergens: NormalizedAllergens,
  dish: Pick<Dish, 'name' | 'allergens' | 'vegType'>,
): AllergenCheck {
  const conflicts: AllergenConflict[] = [];
  const recorded = new Set<string>(dish.allergens);

  for (const token of allergens.tracked) {
    if (recorded.has(token)) {
      conflicts.push({
        code: 'ALLERGEN_CONFLICT',
        allergen: token,
        source: 'recorded',
        message: `${dish.name} records ${label(token)}, which is in your allergy list`,
      });
    }
  }
  if (allergens.tracked.includes('egg') && dish.vegType === 'egg' && !recorded.has('egg')) {
    conflicts.push({
      code: 'ALLERGEN_CONFLICT',
      allergen: 'egg',
      source: 'veg_type',
      message: `${dish.name} is an egg dish and you are allergic to egg`,
    });
  }
  const blockedTerms = new Set(conflicts.map((c) => c.allergen));
  for (const u of allergens.untracked) {
    if (u.keywords.some((kw) => nameMatches(dish.name, kw))) {
      conflicts.push({
        code: 'ALLERGEN_CONFLICT',
        allergen: u.term,
        source: 'name_keyword',
        message: `${dish.name} appears to contain ${u.term} (name match; the dataset does not record ${u.term})`,
      });
      blockedTerms.add(u.term);
    }
  }
  for (const term of allergens.terms) {
    if (blockedTerms.has(term) || isAllergenToken(term)) continue;
    if (nameMatches(dish.name, term.replace(/_/g, ' '))) {
      conflicts.push({
        code: 'ALLERGEN_CONFLICT',
        allergen: term,
        source: 'name_keyword',
        message: `${dish.name} names "${term.replace(/_/g, ' ')}", which is in your allergy list`,
      });
      blockedTerms.add(term);
    }
  }

  const unverifiable: AllergenUnverifiable[] = [];
  for (const u of allergens.untracked) {
    if (blockedTerms.has(u.term)) continue;
    const name = u.term.replace(/_/g, ' ');
    unverifiable.push({
      code: 'ALLERGEN_UNVERIFIABLE',
      allergen: u.term,
      source: 'untracked',
      message:
        `The catalogue does not record ${name}, so ${dish.name} cannot be confirmed free of it. ` +
        `Dishes cannot be added or ordered while ${name} is on your allergy list; check ` +
        `ingredients with the restaurant, or correct your profile if ${name} was added by mistake.`,
    });
  }

  const advisories: AllergenAdvisory[] = [];
  if (conflicts.length === 0) {
    if (allergens.tracked.includes('tree_nut') && recorded.has('peanut')) {
      advisories.push({
        code: 'PEANUT_TREE_NUT_NOTE',
        allergen: 'peanut',
        message: `${dish.name} records peanut (not a tree nut); mention it to a tree-nut-allergic user`,
      });
    }
    if (allergens.tracked.includes('peanut') && recorded.has('tree_nut')) {
      advisories.push({
        code: 'PEANUT_TREE_NUT_NOTE',
        allergen: 'tree_nut',
        message: `${dish.name} records tree nuts (not peanut); mention it to a peanut-allergic user`,
      });
    }
  }
  return { conflicts, unverifiable, advisories };
}

function label(token: AllergenToken): string {
  return token === 'tree_nut' ? 'tree nuts' : token;
}

export { ALLERGEN_TOKENS };
