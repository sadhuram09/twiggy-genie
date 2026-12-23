import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { buildCatalog } from '../../../src/server/domain/catalog.js';
import type { SearchInput } from '../../../src/server/domain/search.js';
import { searchCatalog, tokenize } from '../../../src/server/domain/search.js';
import { miniCatalog, profile } from '../../helpers/fixtures.js';

const catalog = miniCatalog();
const ctx = (p = profile('nonveg', 'Bengaluru')) => ({ catalog, profile: p, origin: null });
const dishIds = (out: ReturnType<typeof searchCatalog>) =>
  out.results.flatMap((r) => r.matching_dishes.map((d) => d.id));
const wide: SearchInput = { limit: 10, dishes_per_restaurant: 5 };

describe('searchCatalog: hard rules', () => {
  it('searches only the profile city and only open restaurants', () => {
    const out = searchCatalog(ctx(), wide);
    const restaurants = out.results.map((r) => r.restaurant.id);
    expect(restaurants).toEqual(expect.arrayContaining(['R901', 'R902']));
    expect(restaurants).not.toContain('R903'); // closed
    expect(restaurants).not.toContain('R904'); // Pune
    expect(
      out.results.every((r) => r.restaurant.city === 'Bengaluru' && r.restaurant.is_open),
    ).toBe(true);
  });

  it('applies the profile diet and allergens to every result', () => {
    const out = searchCatalog(ctx(profile('veg', 'Bengaluru', ['soy'])), wide);
    expect(dishIds(out).sort()).toEqual(['D9001', 'D9002']);
    expect(out.results.flatMap((r) => r.matching_dishes).every((d) => d.compatible)).toBe(true);
  });

  it('lets diet_filter tighten but never loosen the profile diet', () => {
    expect(dishIds(searchCatalog(ctx(), { ...wide, diet_filter: 'jain' }))).toEqual(['D9001']);
    const loosen = searchCatalog(ctx(profile('jain', 'Bengaluru')), {
      ...wide,
      diet_filter: 'eggetarian',
    });
    expect(dishIds(loosen)).toEqual(['D9001']);
    expect(loosen.profile_applied.diet).toBe('jain');
    expect(loosen.notices.join(' ')).toMatch(/cannot loosen/);
  });

  it('exclude_allergens only adds restrictions', () => {
    const out = searchCatalog(ctx(profile('nonveg', 'Bengaluru', ['dairy'])), {
      ...wide,
      exclude_allergens: ['peanut'],
    });
    expect(out.profile_applied.allergens).toEqual(['dairy', 'peanut']);
    expect(dishIds(out)).not.toContain('D9002');
    expect(dishIds(out)).not.toContain('D9007');
  });

  it('blocks fish by name and reports fish as unverified', () => {
    const out = searchCatalog(ctx(profile('nonveg', 'Bengaluru', ['fish'])), wide);
    expect(dishIds(out)).not.toContain('D9005');
    expect(out.profile_applied.unverified_allergens).toEqual(['fish']);
    const advisories = out.results.flatMap((r) =>
      r.matching_dishes.flatMap((d) => d.advisories.map((a) => a.code)),
    );
    expect(advisories.length).toBeGreaterThan(0);
    expect(new Set(advisories)).toEqual(new Set(['ALLERGEN_NOT_TRACKED']));
  });
});

describe('searchCatalog: filters', () => {
  it.each<[string, SearchInput, string[]]>([
    ['cuisine', { cuisine: 'Chinese' }, ['D9006', 'D9007']],
    ['max price (inclusive)', { max_price_inr: 160 }, ['D9001', 'D9003']],
    ['min restaurant rating', { min_rating: 4.4 }, ['D9001', 'D9002', 'D9003', 'D9004', 'D9005']],
    ['spice range', { spice_min: 4, spice_max: 4 }, ['D9005', 'D9007']],
    ['query', { query: 'dosa' }, ['D9001', 'D9002', 'D9003']],
    ['combined', { query: 'dosa', max_price_inr: 170, spice_max: 2 }, ['D9001', 'D9003']],
  ])('%s', (_name, filters, expected) => {
    expect(dishIds(searchCatalog(ctx(), { ...wide, ...filters })).sort()).toEqual(expected);
  });

  it('filters by ETA from the assumed city centre', () => {
    const all = searchCatalog(ctx(), wide);
    const etas = all.results.flatMap((r) =>
      r.matching_dishes.map((d) => d.eta_minutes ?? Infinity),
    );
    const cutoff = Math.min(...etas);
    const out = searchCatalog(ctx(), { ...wide, max_eta_minutes: cutoff });
    expect(out.eta_basis).toBe('city_centre_assumed');
    expect(
      out.results
        .flatMap((r) => r.matching_dishes)
        .every((d) => (d.eta_minutes ?? Infinity) <= cutoff),
    ).toBe(true);
    expect(dishIds(out).length).toBeGreaterThan(0);
  });

  it('bounds limit and validates input strictly', () => {
    expect(() => searchCatalog(ctx(), { limit: 11 })).toThrow(ZodError);
    expect(() => searchCatalog(ctx(), { spice_min: 4, spice_max: 2 })).toThrow(ZodError);
    expect(() => searchCatalog(ctx(), { city: 'Pune' } as unknown as SearchInput)).toThrow(
      ZodError,
    );
    expect(searchCatalog(ctx(), { limit: 1 }).results).toHaveLength(1);
  });
});

describe('searchCatalog: empty results explain themselves without unsafe alternatives', () => {
  it('CUISINE_NOT_IN_CITY never substitutes another city', () => {
    const out = searchCatalog(ctx(), { cuisine: 'North Indian' }); // only in Pune
    expect(out.results).toEqual([]);
    expect(out.empty_reason?.code).toBe('CUISINE_NOT_IN_CITY');
  });

  it('ALL_MATCHES_CLOSED when only a closed restaurant matches', () => {
    const out = searchCatalog(ctx(), { cuisine: 'Desserts' });
    expect(out.empty_reason?.code).toBe('ALL_MATCHES_CLOSED');
  });

  it('ALL_MATCHES_CONFLICT_WITH_PROFILE when every match conflicts with diet/allergens', () => {
    const out = searchCatalog(ctx(profile('veg', 'Bengaluru', ['soy'])), { cuisine: 'Chinese' });
    expect(out.empty_reason?.code).toBe('ALL_MATCHES_CONFLICT_WITH_PROFILE');
    // The only relaxation offered is dropping the optional cuisine filter, never the allergy.
    expect(out.empty_reason?.relaxation_options).toEqual([
      { filter: 'cuisine', would_match_restaurants: 1 },
    ]);
  });

  it('NO_MATCH lists blocking filters and relaxations that stay compatible', () => {
    const p = profile('veg', 'Bengaluru');
    const out = searchCatalog(ctx(p), { query: 'dosa', max_price_inr: 100 });
    expect(out.empty_reason).toEqual({
      code: 'NO_MATCH',
      blocking_filters: ['max_price_inr'],
      relaxation_options: [{ filter: 'max_price_inr', would_match_restaurants: 1 }],
    });
    // Following the relaxation yields exactly that many restaurants, all compatible.
    const relaxed = searchCatalog(ctx(p), { query: 'dosa' });
    expect(relaxed.total_matching_restaurants).toBe(1);
    expect(relaxed.results.flatMap((r) => r.matching_dishes).every((d) => d.compatible)).toBe(true);
  });

  it('a bare number in the query never matches a restaurant on its own', () => {
    expect(tokenize('House No. 7 please')).toEqual(['house', 'no', '7']);
    expect(searchCatalog(ctx(), { query: '901' }).results).toEqual([]);
  });
});

describe('searchCatalog: determinism', () => {
  it('returns identical output for identical input, regardless of catalogue load order', () => {
    const shuffled = buildCatalog(
      [...catalog.restaurants.values()].reverse(),
      [...catalog.dishes.values()].reverse(),
      'shuffled',
    );
    const a = searchCatalog(ctx(), wide);
    const b = searchCatalog(
      { catalog: shuffled, profile: profile('nonveg', 'Bengaluru'), origin: null },
      wide,
    );
    expect(b).toEqual(a);
    for (const sort of ['rating', 'eta', 'price'] as const) {
      expect(searchCatalog(ctx(), { ...wide, sort })).toEqual(
        searchCatalog(ctx(), { ...wide, sort }),
      );
    }
  });

  it('sort=price orders dishes by ascending price', () => {
    const out = searchCatalog(ctx(), { ...wide, sort: 'price' });
    for (const r of out.results) {
      const prices = r.matching_dishes.map((d) => d.price_inr);
      expect(prices).toEqual([...prices].sort((x, y) => x - y));
    }
  });
});
