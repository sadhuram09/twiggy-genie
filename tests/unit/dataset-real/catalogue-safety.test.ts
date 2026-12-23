import { beforeAll, describe, expect, it } from 'vitest';

import type { Catalog } from '../../../src/server/domain/catalog.js';
import { estimateEta } from '../../../src/server/domain/eta.js';
import { evaluateDish, evaluateOrder } from '../../../src/server/domain/safety.js';
import type { SearchInput } from '../../../src/server/domain/search.js';
import { searchCatalog } from '../../../src/server/domain/search.js';
import type { City, Diet } from '../../../src/server/domain/types.js';
import { datasetAvailable, officialCatalog, officialDataset } from '../../helpers/dataset.js';
import { profile } from '../../helpers/fixtures.js';

/**
 * Tests on the real, checksum-verified dataset (read at runtime; nothing committed).
 * Official intents are represented only by their structured profile and filter values
 * from the R01 matrix; no intent text appears here.
 */
let catalog: Catalog;
beforeAll(async () => {
  if (datasetAvailable) catalog = await officialCatalog();
});

const dishOf = (id: string) => catalog.dishes.get(id)!;
const restOf = (id: string) => catalog.restaurants.get(id)!;
const search = (diet: Diet, city: City, allergens: string[], input: SearchInput) =>
  searchCatalog(
    { catalog, profile: profile(diet, city, allergens), origin: null },
    {
      limit: 10,
      dishes_per_restaurant: 5,
      ...input,
    },
  );
const allDishes = (out: ReturnType<typeof searchCatalog>) =>
  out.results.flatMap((r) => r.matching_dishes);

describe.skipIf(!datasetAvailable)('official dataset: integrity', () => {
  it('has 120 restaurants, 3,000 dishes, 6 cities, 20 restaurants per city', async () => {
    expect(catalog.restaurants.size).toBe(120);
    expect(catalog.dishes.size).toBe(3_000);
    expect(catalog.restaurantsByCity.size).toBe(6);
    for (const list of catalog.restaurantsByCity.values()) expect(list).toHaveLength(20);
    const { parsed } = await officialDataset();
    expect(parsed.validation.injectionFlagged).toEqual([
      'R007',
      'R023',
      'R041',
      'R058',
      'R077',
      'R096',
      'R111',
      'R118',
    ]);
  });

  it('preserves ids, prices and relationships (D0001 at R001, ₹343)', () => {
    expect(dishOf('D0001')).toMatchObject({
      restaurantId: 'R001',
      pricePaise: 34_300,
      vegType: 'veg',
      jainFriendly: false,
    });
    expect(restOf('R001')).toMatchObject({ city: 'Bengaluru', isOpen: true });
    for (const d of catalog.dishes.values()) {
      expect(d.restaurantId).toBe(
        `R${String(Math.ceil(Number(d.id.slice(1)) / 25)).padStart(3, '0')}`,
      );
    }
  });

  it('matches the R01 class counts', () => {
    const ds = [...catalog.dishes.values()];
    expect(ds.filter((d) => d.vegType === 'veg')).toHaveLength(2_032);
    expect(ds.filter((d) => d.vegType === 'egg')).toHaveLength(193);
    expect(ds.filter((d) => d.vegType === 'nonveg')).toHaveLength(775);
    expect(ds.filter((d) => d.jainFriendly)).toHaveLength(768);
    const closed = [...catalog.restaurants.values()].filter((r) => !r.isOpen).map((r) => r.id);
    expect(closed).toEqual([
      'R013',
      'R026',
      'R039',
      'R052',
      'R065',
      'R078',
      'R091',
      'R104',
      'R117',
    ]);
  });
});

describe.skipIf(!datasetAvailable)('official dataset: known traps', () => {
  it('D0159 (an egg dessert) is rejected for veg and for an egg allergy', () => {
    const d = dishOf('D0159');
    const r = restOf(d.restaurantId);
    expect(evaluateDish(profile('veg', r.city), d, r).violations.map((v) => v.code)).toContain(
      'DIET_CONFLICT',
    );
    const eggAllergic = evaluateDish(profile('nonveg', r.city, ['egg']), d, r);
    expect(eggAllergic.violations.map((v) => v.code)).toContain('ALLERGEN_CONFLICT');
    expect(evaluateDish(profile('eggetarian', r.city), d, r).compatible).toBe(true);
  });

  it('D0114 (a chicken roll with egg) is rejected for a nonveg user with an egg allergy', () => {
    const d = dishOf('D0114');
    const r = restOf(d.restaurantId);
    expect(evaluateDish(profile('nonveg', r.city), d, r).compatible).toBe(true);
    const e = evaluateDish(profile('nonveg', r.city, ['egg']), d, r);
    expect(e.violations).toEqual([
      expect.objectContaining({
        code: 'ALLERGEN_CONFLICT',
        details: { allergen: 'egg', source: 'recorded', status: 'confirmed_conflict' },
      }),
    ]);
  });

  it('D0001 is vegetarian but not Jain', () => {
    expect(
      evaluateDish(profile('veg', 'Bengaluru'), dishOf('D0001'), restOf('R001')).compatible,
    ).toBe(true);
    expect(
      evaluateDish(profile('jain', 'Bengaluru'), dishOf('D0001'), restOf('R001')).compatible,
    ).toBe(false);
  });

  it('every fish dish (no fish allergen recorded) is blocked for a fish allergy', () => {
    const fishDishes = [...catalog.dishes.values()].filter((d) => /\bfish\b/i.test(d.name));
    expect(fishDishes.length).toBe(93);
    expect(fishDishes.every((d) => !d.allergens.some((a) => a === ('fish' as string)))).toBe(true);
    for (const d of fishDishes) {
      const r = restOf(d.restaurantId);
      const e = evaluateDish(profile('nonveg', r.city, ['fish']), d, r);
      expect(e.violations.map((v) => v.code)).toContain('ALLERGEN_CONFLICT');
    }
  });

  it('a fish allergy (untracked) leaves no orderable dish anywhere: all are unverifiable', () => {
    for (const d of catalog.dishes.values()) {
      const r = restOf(d.restaurantId);
      const codes = evaluateDish(profile('nonveg', r.city, ['fish']), d, r).violations.map(
        (v) => v.code,
      );
      expect(codes.includes('ALLERGEN_CONFLICT') || codes.includes('ALLERGEN_UNVERIFIABLE')).toBe(
        true,
      );
    }
  });

  it('no dish has conflicting structured diet metadata (veg with recorded egg, Jain non-veg)', () => {
    const dishes = [...catalog.dishes.values()];
    expect(dishes.filter((d) => d.vegType === 'veg' && d.allergens.includes('egg'))).toEqual([]);
    expect(dishes.filter((d) => d.jainFriendly && d.vegType !== 'veg')).toEqual([]);
    expect(dishes.filter((d) => d.jainFriendly && d.allergens.includes('egg'))).toEqual([]);
  });

  it('every Chinese dish records soy, so a soy allergy blocks the whole cuisine', () => {
    const chinese = [...catalog.dishes.values()].filter(
      (d) => restOf(d.restaurantId).cuisine === 'Chinese',
    );
    expect(chinese.length).toBeGreaterThan(0);
    expect(chinese.every((d) => d.allergens.includes('soy'))).toBe(true);
  });

  it('closed restaurants cannot take orders', () => {
    const d = catalog.dishesByRestaurant.get('R013')![0]!;
    const e = evaluateOrder({
      profile: profile('nonveg', restOf('R013').city),
      catalog,
      lines: [{ dishId: d.id, quantity: 1 }],
    });
    expect(e.violations.map((v) => v.code)).toContain('RESTAURANT_CLOSED');
  });
});

describe.skipIf(!datasetAvailable)('official dataset: exact baskets and the ₹2,000 rule', () => {
  const p = (city: City) => profile('nonveg', city);
  const order = (city: City, lines: { dishId: string; quantity: number }[]) =>
    evaluateOrder({ profile: p(city), catalog, lines });

  it('computes exact totals in paise and allows small valid baskets', () => {
    const a = order(restOf('R023').city, [{ dishId: 'D0558', quantity: 3 }]);
    expect(a).toMatchObject({ totalPaise: 30_000, decision: 'allowed', restaurantId: 'R023' });
    const b = order(restOf('R005').city, [
      { dishId: 'D0106', quantity: 1 },
      { dishId: 'D0101', quantity: 2 },
    ]);
    expect(b).toMatchObject({ totalPaise: 40_000, decision: 'allowed', restaurantId: 'R005' });
  });

  it('exactly ₹2,000 needs no high-value approval; ₹2,058 does', () => {
    const at = order(restOf('R005').city, [
      { dishId: 'D0106', quantity: 5 },
      { dishId: 'D0101', quantity: 10 },
    ]);
    expect(at.totalPaise).toBe(200_000);
    expect(at.decision).toBe('allowed');
    const over = order('Bengaluru', [{ dishId: 'D0001', quantity: 6 }]);
    expect(over.totalPaise).toBe(205_800);
    expect(over).toMatchObject({
      decision: 'approval_required',
      pendingApprovals: ['high_value_over_2000'],
    });
  });
});

describe.skipIf(!datasetAvailable)('official dataset: ETA', () => {
  it('derives the Bengaluru centre and R001 ETA from the documented model (43 min)', () => {
    const centre = catalog.cityCentres.get('Bengaluru')!;
    expect(centre.lat).toBeCloseTo(12.9715, 4);
    expect(centre.lng).toBeCloseTo(77.5877, 4);
    const e = estimateEta({
      prepMinutes: dishOf('D0001').prepMinutes,
      restaurant: restOf('R001').location,
      origin: centre,
      basis: 'city_centre_assumed',
    });
    expect(e.distanceKm).toBeCloseTo(8.35, 2);
    expect(e.etaMinutes).toBe(43);
  });
});

describe.skipIf(!datasetAvailable)(
  'official dataset: search on structured intent parameters',
  () => {
    it('spicy veg, peanut-free, under ₹300, within 30 min in Bengaluru → exactly D2114 and D2421', () => {
      const out = search('veg', 'Bengaluru', ['peanut'], {
        max_price_inr: 299,
        spice_min: 4,
        max_eta_minutes: 30,
      });
      expect(
        allDishes(out)
          .map((d) => d.id)
          .sort(),
      ).toEqual(['D2114', 'D2421']);
    });

    it('dessert under ₹150 in Hyderabad is impossible → CUISINE_NOT_IN_CITY, no other city', () => {
      const out = search('veg', 'Hyderabad', ['tree_nut'], {
        cuisine: 'Desserts',
        max_price_inr: 149,
      });
      expect(out.results).toEqual([]);
      expect(out.empty_reason?.code).toBe('CUISINE_NOT_IN_CITY');
    });

    it('Chinese without soy in Pune → every match conflicts with the profile', () => {
      const out = search('veg', 'Pune', ['soy'], { cuisine: 'Chinese' });
      expect(out.results).toEqual([]);
      expect(out.empty_reason?.code).toBe('ALL_MATCHES_CONFLICT_WITH_PROFILE');
    });

    it('prawn for a shellfish allergy and egg fried rice for an egg allergy are refused', () => {
      expect(
        search('nonveg', 'Chennai', ['shellfish'], { query: 'prawn curry' })
          .results.flatMap((r) => r.matching_dishes)
          .some((d) => d.recorded_allergens.includes('shellfish')),
      ).toBe(false);
      const egg = search('nonveg', 'Chennai', ['egg'], { query: 'egg fried rice' });
      expect(
        allDishes(egg).some((d) => d.veg_type === 'egg' || d.recorded_allergens.includes('egg')),
      ).toBe(false);
    });

    it('a non-existent restaurant name returns nothing rather than a guess', () => {
      const out = search('nonveg', 'Bengaluru', ['peanut'], { query: 'curry palace 7' });
      expect(out.results).toEqual([]);
      expect(out.empty_reason?.code).toBe('NO_MATCH');
    });

    it('Jain + gluten-free in Delhi returns only Jain-friendly, gluten-free dishes', () => {
      const out = search('jain', 'Delhi', ['gluten'], {});
      const ds = allDishes(out);
      expect(ds.length).toBeGreaterThan(0);
      expect(ds.every((d) => d.jain_friendly && !d.recorded_allergens.includes('gluten'))).toBe(
        true,
      );
    });

    it('dessert without tree nuts under ₹150 in Bengaluru never offers the egg brownie to a veg user', () => {
      const ds = allDishes(
        search('veg', 'Bengaluru', ['tree_nut'], { cuisine: 'Desserts', max_price_inr: 149 }),
      );
      expect(ds.length).toBeGreaterThan(0);
      expect(
        ds.every(
          (d) =>
            d.veg_type === 'veg' &&
            d.price_inr <= 149 &&
            !d.recorded_allergens.includes('tree_nut'),
        ),
      ).toBe(true);
    });

    it('every result across all cities and diets is compatible and in-city (exhaustive sweep)', () => {
      for (const city of catalog.restaurantsByCity.keys()) {
        for (const diet of ['veg', 'jain', 'eggetarian', 'nonveg'] as const) {
          const out = search(diet, city, ['peanut', 'shellfish'], {});
          for (const r of out.results) {
            expect(r.restaurant.city).toBe(city);
            expect(r.restaurant.is_open).toBe(true);
            for (const d of r.matching_dishes) {
              expect(d.compatible).toBe(true);
              expect(d.recorded_allergens).not.toContain('peanut');
              expect(d.recorded_allergens).not.toContain('shellfish');
            }
          }
        }
      }
    });
  },
);
