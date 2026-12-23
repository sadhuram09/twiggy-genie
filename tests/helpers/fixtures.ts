import { normalizeAllergens } from '../../src/server/domain/allergens.js';
import type { Catalog } from '../../src/server/domain/catalog.js';
import { buildCatalog } from '../../src/server/domain/catalog.js';
import type { ShopperProfile } from '../../src/server/domain/safety.js';
import type { City, Diet, Dish, Restaurant } from '../../src/server/domain/types.js';

/** Synthetic records (not dataset copies) for tests that must run without the dataset. */
export function restaurant(overrides: Partial<Restaurant> & { id: string }): Restaurant {
  return {
    name: `Test Kitchen ${overrides.id}`,
    city: 'Bengaluru',
    cuisine: 'South Indian',
    location: { lat: 12.97, lng: 77.59 },
    rating: 4.0,
    priceBand: 2,
    isOpen: true,
    openHours: '10:00-23:00',
    ...overrides,
  };
}

export function dish(overrides: Partial<Dish> & { id: string; restaurantId: string }): Dish {
  return {
    name: `Test Dish ${overrides.id}`,
    vegType: 'veg',
    jainFriendly: false,
    spiceLevel: 2,
    allergens: [],
    pricePaise: 20_000,
    prepMinutes: 15,
    rating: 4.0,
    ...overrides,
  };
}

export function profile(
  diet: Diet,
  city: City,
  allergens: string[] = [],
  defaultBudgetPaise: number | null = null,
): ShopperProfile {
  return { diet, city, allergens: normalizeAllergens(allergens), defaultBudgetPaise };
}

/** A small two-city catalogue covering every veg_type, closed and cross-city cases. */
export function miniCatalog(): Catalog {
  const rs = [
    restaurant({ id: 'R901', name: 'Alpha Tiffins', cuisine: 'South Indian', rating: 4.5 }),
    restaurant({
      id: 'R902',
      name: 'Beta Wok',
      cuisine: 'Chinese',
      rating: 4.1,
      location: { lat: 13.0, lng: 77.62 },
    }),
    restaurant({ id: 'R903', name: 'Gamma Sweets', cuisine: 'Desserts', isOpen: false }),
    restaurant({
      id: 'R904',
      name: 'Delta Grill',
      city: 'Pune',
      cuisine: 'North Indian',
      location: { lat: 18.52, lng: 73.86 },
    }),
  ];
  const ds = [
    dish({
      id: 'D9001',
      restaurantId: 'R901',
      name: 'Plain Dosa',
      jainFriendly: true,
      pricePaise: 12_000,
      spiceLevel: 1,
    }),
    dish({
      id: 'D9002',
      restaurantId: 'R901',
      name: 'Ghee Roast Dosa',
      allergens: ['dairy'],
      pricePaise: 18_000,
      spiceLevel: 3,
    }),
    dish({
      id: 'D9003',
      restaurantId: 'R901',
      name: 'Egg Dosa',
      vegType: 'egg',
      allergens: ['egg'],
      pricePaise: 16_000,
    }),
    dish({
      id: 'D9004',
      restaurantId: 'R901',
      name: 'Chicken Chettinad',
      vegType: 'nonveg',
      pricePaise: 30_000,
      spiceLevel: 5,
    }),
    dish({
      id: 'D9005',
      restaurantId: 'R901',
      name: 'Fish Fry',
      vegType: 'nonveg',
      pricePaise: 28_000,
      spiceLevel: 4,
    }),
    dish({
      id: 'D9006',
      restaurantId: 'R902',
      name: 'Veg Noodles',
      allergens: ['gluten', 'soy'],
      pricePaise: 22_000,
      spiceLevel: 3,
    }),
    dish({
      id: 'D9007',
      restaurantId: 'R902',
      name: 'Peanut Chicken',
      vegType: 'nonveg',
      allergens: ['soy', 'peanut'],
      pricePaise: 32_000,
      spiceLevel: 4,
    }),
    dish({
      id: 'D9008',
      restaurantId: 'R903',
      name: 'Walnut Brownie',
      vegType: 'egg',
      allergens: ['egg', 'tree_nut', 'dairy'],
      pricePaise: 14_000,
    }),
    dish({
      id: 'D9009',
      restaurantId: 'R904',
      name: 'Paneer Tikka',
      allergens: ['dairy'],
      pricePaise: 26_000,
    }),
  ];
  return buildCatalog(rs, ds, 'test');
}
