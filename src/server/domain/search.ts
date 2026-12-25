import { z } from 'zod';

import { mergeAllergens } from './allergens.js';
import type { Catalog } from './catalog.js';
import { stricterDiet } from './diet.js';
import type { EtaEstimate, OriginBasis } from './eta.js';
import { estimateEta } from './eta.js';
import { rupeesToPaise } from './money.js';
import type { DishSummaryDto, RestaurantSummaryDto } from './projections.js';
import { toDishSummary, toRestaurantSummary } from './projections.js';
import type { DishEvaluation, ShopperProfile } from './safety.js';
import { evaluateDish } from './safety.js';
import type { Diet, Dish, GeoPoint, Restaurant } from './types.js';
import { CUISINES } from './types.js';

/**
 * Deterministic catalogue search (R02 `search_restaurants`, decisions D19/D20).
 *
 * Hard rules, never relaxed: the profile city (no other city is ever searched), the profile
 * diet (a per-search diet filter can only tighten it), profile allergens (per-search
 * exclusions can only add), open restaurants only. Optional filters only narrow results.
 * When nothing matches, the response explains why and offers relaxations of OPTIONAL filters
 * only, each counted with every hard rule still enforced.
 */
export const SearchInputSchema = z
  .object({
    query: z.string().trim().max(100).optional(),
    cuisine: z.enum(CUISINES).optional(),
    max_price_inr: z.number().int().min(1).max(100_000).optional(),
    min_rating: z.number().min(0).max(5).optional(),
    max_eta_minutes: z.number().int().min(1).max(240).optional(),
    spice_min: z.number().int().min(0).max(5).optional(),
    spice_max: z.number().int().min(0).max(5).optional(),
    diet_filter: z.enum(['veg', 'jain', 'eggetarian']).optional(),
    exclude_allergens: z.array(z.string().max(40)).max(20).optional(),
    sort: z.enum(['relevance', 'rating', 'eta', 'price']).default('relevance'),
    limit: z.number().int().min(1).max(10).default(5),
    dishes_per_restaurant: z.number().int().min(1).max(5).default(3),
  })
  .strict()
  .refine(
    (v) => v.spice_min === undefined || v.spice_max === undefined || v.spice_min <= v.spice_max,
    {
      message: 'spice_min must not exceed spice_max',
    },
  );
export type SearchInput = z.input<typeof SearchInputSchema>;
type ParsedInput = z.output<typeof SearchInputSchema>;

/** Optional filters that may be offered for relaxation (never profile rules). */
export type OptionalFilter =
  'query' | 'cuisine' | 'max_price_inr' | 'min_rating' | 'max_eta_minutes' | 'spice';

export type EmptyReasonCode =
  | 'NO_MATCH'
  | 'CUISINE_NOT_IN_CITY'
  | 'ALL_MATCHES_CONFLICT_WITH_PROFILE'
  | 'ALL_MATCHES_CLOSED'
  | 'ALLERGEN_UNVERIFIABLE';

export interface SearchOutput {
  profile_applied: {
    diet: Diet;
    city: string;
    allergens: string[];
    unverified_allergens: string[];
  };
  eta_basis: OriginBasis;
  results: {
    restaurant: RestaurantSummaryDto;
    matching_dishes: DishSummaryDto[];
    match_count: number;
  }[];
  total_matching_restaurants: number;
  empty_reason: {
    code: EmptyReasonCode;
    blocking_filters: string[];
    relaxation_options: { filter: string; would_match_restaurants: number }[];
  } | null;
  notices: string[];
}

export interface SearchContext {
  readonly catalog: Catalog;
  readonly profile: ShopperProfile;
  /** Saved delivery coordinates, or null to use the assumed city centre. */
  readonly origin: GeoPoint | null;
}

const STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'any',
  'are',
  'at',
  'below',
  'best',
  'can',
  'dish',
  'dishes',
  'find',
  'food',
  'for',
  'from',
  'get',
  'good',
  'i',
  'in',
  'is',
  'it',
  'like',
  'me',
  'my',
  'near',
  'nice',
  'of',
  'or',
  'order',
  'please',
  'show',
  'some',
  'something',
  'the',
  'to',
  'under',
  'want',
  'with',
  'would',
  'restaurant',
  'restaurants',
  'place',
  // Hinglish filler (never a dish word): "paneer wala kuch chahiye", "accha biryani dikhao".
  'kuch',
  'wala',
  'wali',
  'chahiye',
  'mujhe',
  'accha',
  'achha',
  'acha',
  'koi',
  'dikhao',
  'batao',
]);

/** Query synonyms (token → equivalent catalogue tokens). Small, reviewed, deterministic. */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  sweet: ['dessert'],
  mithai: ['dessert'],
  noodle: ['noodles'],
  prawns: ['prawn'],
  shrimp: ['prawn'],
  curd: ['dahi'],
  roll: ['roll', 'kathi'],
};

function stem(token: string): string {
  return token.length > 4 && token.endsWith('s') && !token.endsWith('ss')
    ? token.slice(0, -1)
    : token;
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0 && !STOPWORDS.has(t))
    .map(stem);
}

function relevance(queryTokens: readonly string[], dish: Dish, restaurant: Restaurant): number {
  if (queryTokens.length === 0) return 0;
  const fieldTokens = new Set([
    ...tokenize(dish.name),
    ...tokenize(restaurant.name),
    ...tokenize(restaurant.cuisine),
  ]);
  let matched = 0;
  let matchedWord = false;
  for (const q of queryTokens) {
    const variants = [q, ...(SYNONYMS[q] ?? []).map(stem)];
    const hit = variants.some(
      (v) => fieldTokens.has(v) || (v.length >= 4 && [...fieldTokens].some((f) => f.startsWith(v))),
    );
    if (hit) {
      matched++;
      if (!/^\d+$/.test(q)) matchedWord = true;
    }
  }
  const score = matched / queryTokens.length;
  // At least half the query, and at least one real word (a bare number never matches).
  return matchedWord && score >= 0.5 ? score : 0;
}

interface Candidate {
  readonly restaurant: Restaurant;
  readonly dish: Dish;
  readonly eta: EtaEstimate;
  readonly relevance: number;
  readonly failed: readonly OptionalFilter[];
  readonly evaluation: DishEvaluation;
  readonly score: number;
}

export function searchCatalog(ctx: SearchContext, rawInput: SearchInput): SearchOutput {
  const input: ParsedInput = SearchInputSchema.parse(rawInput);
  const { catalog, profile } = ctx;
  const notices: string[] = [];

  const diet = input.diet_filter ? stricterDiet(profile.diet, input.diet_filter) : profile.diet;
  if (input.diet_filter && diet !== input.diet_filter) {
    notices.push(
      `diet_filter "${input.diet_filter}" cannot loosen your profile diet (${profile.diet}); the profile diet was applied.`,
    );
  }
  const allergens = mergeAllergens(profile.allergens, input.exclude_allergens ?? []);
  const effective: ShopperProfile = { ...profile, diet, allergens };
  for (const u of allergens.untracked) {
    notices.push(
      `The catalogue does not record ${u.term.replace(/_/g, ' ')}; no dish can be confirmed free of it, so dishes cannot be added or ordered while it is on your allergy list.`,
    );
  }

  const centre = catalog.cityCentres.get(profile.city);
  const origin = ctx.origin ?? centre ?? null;
  const basis: OriginBasis = ctx.origin ? 'profile_address' : 'city_centre_assumed';
  if (!ctx.origin)
    notices.push('ETAs are estimated from the assumed city centre (no saved address).');

  const queryTokens = input.query ? tokenize(input.query) : [];
  const hasQuery = queryTokens.length > 0;
  const maxPricePaise =
    input.max_price_inr !== undefined ? rupeesToPaise(input.max_price_inr) : null;
  const cityRestaurants = catalog.restaurantsByCity.get(profile.city) ?? [];

  const candidates: Candidate[] = [];
  for (const restaurant of cityRestaurants) {
    for (const dish of catalog.dishesByRestaurant.get(restaurant.id) ?? []) {
      const eta = origin
        ? estimateEta({
            prepMinutes: dish.prepMinutes,
            restaurant: restaurant.location,
            origin,
            basis,
          })
        : null;
      if (!eta) continue; // a city without restaurants has no centre and no candidates
      const rel = hasQuery ? relevance(queryTokens, dish, restaurant) : 0;
      const failed: OptionalFilter[] = [];
      if (hasQuery && rel === 0) failed.push('query');
      if (input.cuisine && restaurant.cuisine !== input.cuisine) failed.push('cuisine');
      if (maxPricePaise !== null && dish.pricePaise > maxPricePaise) failed.push('max_price_inr');
      if (input.min_rating !== undefined && restaurant.rating < input.min_rating)
        failed.push('min_rating');
      if (input.max_eta_minutes !== undefined && eta.etaMinutes > input.max_eta_minutes) {
        failed.push('max_eta_minutes');
      }
      if (
        (input.spice_min !== undefined && dish.spiceLevel < input.spice_min) ||
        (input.spice_max !== undefined && dish.spiceLevel > input.spice_max)
      ) {
        failed.push('spice');
      }
      candidates.push({
        restaurant,
        dish,
        eta,
        relevance: rel,
        failed,
        evaluation: evaluateDish(effective, dish, restaurant),
        score: rel * 3 + dish.rating + restaurant.rating * 0.5 - eta.etaMinutes / 30,
      });
    }
  }

  const compare = comparator(input.sort);
  const matches = candidates.filter((c) => c.failed.length === 0 && c.evaluation.compatible);
  const grouped = groupByRestaurant(matches, compare);
  const results = grouped.slice(0, input.limit).map(({ restaurant, dishes }) => ({
    restaurant: toRestaurantSummary(restaurant, distanceOf(dishes[0])),
    matching_dishes: dishes
      .slice(0, input.dishes_per_restaurant)
      .map((c) => toDishSummary(c.dish, c.evaluation, c.eta)),
    match_count: dishes.length,
  }));

  return {
    profile_applied: {
      diet,
      city: profile.city,
      allergens: [...allergens.tracked],
      unverified_allergens: allergens.untracked.map((u) => u.term),
    },
    eta_basis: basis,
    results,
    total_matching_restaurants: grouped.length,
    empty_reason:
      grouped.length > 0 ? null : explainEmpty(input, candidates, cityRestaurants, hasQuery),
    notices,
  };
}

function distanceOf(c: Candidate | undefined): number | null {
  return c ? c.eta.distanceKm : null;
}

type Compare = (a: Candidate, b: Candidate) => number;

function comparator(sort: ParsedInput['sort']): Compare {
  const byId: Compare = (a, b) => (a.dish.id < b.dish.id ? -1 : a.dish.id > b.dish.id ? 1 : 0);
  const byScore: Compare = (a, b) => b.score - a.score || byId(a, b);
  switch (sort) {
    case 'relevance':
      return byScore;
    case 'rating':
      return (a, b) =>
        b.dish.rating - a.dish.rating || b.restaurant.rating - a.restaurant.rating || byId(a, b);
    case 'eta':
      return (a, b) => a.eta.etaMinutes - b.eta.etaMinutes || byScore(a, b);
    case 'price':
      return (a, b) => a.dish.pricePaise - b.dish.pricePaise || byScore(a, b);
  }
}

function groupByRestaurant(
  matches: readonly Candidate[],
  compare: Compare,
): { restaurant: Restaurant; dishes: Candidate[] }[] {
  const map = new Map<string, { restaurant: Restaurant; dishes: Candidate[] }>();
  for (const c of matches) {
    const entry = map.get(c.restaurant.id) ?? { restaurant: c.restaurant, dishes: [] };
    entry.dishes.push(c);
    map.set(c.restaurant.id, entry);
  }
  const groups = [...map.values()];
  groups.forEach((g) => g.dishes.sort(compare));
  // A restaurant ranks by its best dish; ties fall back to restaurant id (stable, deterministic).
  return groups.sort((a, b) => {
    const first = compare(a.dishes[0]!, b.dishes[0]!);
    return first !== 0 ? first : a.restaurant.id < b.restaurant.id ? -1 : 1;
  });
}

function explainEmpty(
  input: ParsedInput,
  candidates: readonly Candidate[],
  cityRestaurants: readonly Restaurant[],
  hasQuery: boolean,
): NonNullable<SearchOutput['empty_reason']> {
  const active: OptionalFilter[] = [];
  if (hasQuery) active.push('query');
  if (input.cuisine) active.push('cuisine');
  if (input.max_price_inr !== undefined) active.push('max_price_inr');
  if (input.min_rating !== undefined) active.push('min_rating');
  if (input.max_eta_minutes !== undefined) active.push('max_eta_minutes');
  if (input.spice_min !== undefined || input.spice_max !== undefined) active.push('spice');

  // Relaxing ONE optional filter at a time; every hard rule (city, diet, allergens, open)
  // still applies, so each count is of genuinely orderable restaurants.
  const relaxation_options = active
    .map((filter) => ({
      filter,
      would_match_restaurants: new Set(
        candidates
          .filter((c) => c.evaluation.compatible && c.failed.every((f) => f === filter))
          .map((c) => c.restaurant.id),
      ).size,
    }))
    .filter((o) => o.would_match_restaurants > 0);

  if (input.cuisine && !cityRestaurants.some((r) => r.cuisine === input.cuisine)) {
    return { code: 'CUISINE_NOT_IN_CITY', blocking_filters: ['cuisine'], relaxation_options };
  }
  const filterMatches = candidates.filter((c) => c.failed.length === 0);
  if (filterMatches.length === 0) {
    const blocking = active.filter((f) => candidates.every((c) => c.failed.includes(f)));
    return {
      code: 'NO_MATCH',
      blocking_filters: blocking.length > 0 ? blocking : active,
      relaxation_options,
    };
  }
  if (filterMatches.every((c) => !c.restaurant.isOpen)) {
    return { code: 'ALL_MATCHES_CLOSED', blocking_filters: [], relaxation_options };
  }
  const openMatches = filterMatches.filter((c) => c.restaurant.isOpen);
  if (
    openMatches.some((c) => c.evaluation.violations.some((v) => v.code === 'ALLERGEN_UNVERIFIABLE'))
  ) {
    return { code: 'ALLERGEN_UNVERIFIABLE', blocking_filters: [], relaxation_options };
  }
  return { code: 'ALL_MATCHES_CONFLICT_WITH_PROFILE', blocking_filters: [], relaxation_options };
}
