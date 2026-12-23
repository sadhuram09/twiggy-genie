import { asc, eq, inArray } from 'drizzle-orm';

import { dishes, restaurants } from '../db/schema.js';
import type { AllergenToken, Dish, Restaurant } from '../domain/types.js';
import type { Exec } from './context.js';

/**
 * Authoritative catalogue reads for mutations. Cart changes, previews and order placement
 * read price, availability, diet and allergen fields from PostgreSQL inside their own
 * transaction, never from the in-memory search cache. The raw description column is never
 * selected here.
 */
export interface DishWithRestaurant {
  readonly dish: Dish;
  readonly restaurant: Restaurant;
}

const dishColumns = {
  id: dishes.id,
  restaurantId: dishes.restaurantId,
  name: dishes.name,
  vegType: dishes.vegType,
  jainFriendly: dishes.jainFriendly,
  spiceLevel: dishes.spiceLevel,
  allergens: dishes.allergens,
  pricePaise: dishes.pricePaise,
  prepMinutes: dishes.prepMinutes,
  rating: dishes.rating,
};

const restaurantColumns = {
  id: restaurants.id,
  name: restaurants.name,
  city: restaurants.city,
  cuisine: restaurants.cuisine,
  lat: restaurants.lat,
  lng: restaurants.lng,
  rating: restaurants.rating,
  priceBand: restaurants.priceBand,
  isOpen: restaurants.isOpen,
  openHours: restaurants.openHours,
};

type RestaurantRow = {
  [K in keyof typeof restaurantColumns]: (typeof restaurantColumns)[K]['_']['data'];
};
type DishRow = { [K in keyof typeof dishColumns]: (typeof dishColumns)[K]['_']['data'] };

export function toRestaurant(r: RestaurantRow): Restaurant {
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    location: { lat: r.lat, lng: r.lng },
    rating: r.rating,
    priceBand: r.priceBand,
    isOpen: r.isOpen,
    openHours: r.openHours,
  };
}

function toDish(d: DishRow): Dish {
  return {
    id: d.id,
    restaurantId: d.restaurantId,
    name: d.name,
    vegType: d.vegType,
    jainFriendly: d.jainFriendly,
    spiceLevel: d.spiceLevel,
    allergens: d.allergens as AllergenToken[],
    pricePaise: d.pricePaise,
    prepMinutes: d.prepMinutes,
    rating: d.rating,
  };
}

/**
 * Reads dishes with their restaurants. With `lock`, the rows are share-locked until the
 * transaction ends, so a concurrent catalogue import cannot change them mid-checkout.
 */
export async function readDishes(
  exec: Exec,
  ids: readonly string[],
  opts: { lock: boolean } = { lock: false },
): Promise<Map<string, DishWithRestaurant>> {
  const unique = [...new Set(ids)].sort();
  const out = new Map<string, DishWithRestaurant>();
  if (unique.length === 0) return out;
  const query = exec
    .select({ d: dishColumns, r: restaurantColumns })
    .from(dishes)
    .innerJoin(restaurants, eq(restaurants.id, dishes.restaurantId))
    .where(inArray(dishes.id, unique))
    .orderBy(asc(restaurants.id), asc(dishes.id));
  const rows = opts.lock ? await query.for('share') : await query;
  for (const row of rows) {
    out.set(row.d.id, { dish: toDish(row.d), restaurant: toRestaurant(row.r) });
  }
  return out;
}

export async function readRestaurant(exec: Exec, id: string): Promise<Restaurant | undefined> {
  const [row] = await exec
    .select(restaurantColumns)
    .from(restaurants)
    .where(eq(restaurants.id, id));
  return row ? toRestaurant(row) : undefined;
}

/** Maps shaped for `evaluateOrder` (safety engine input). */
export function asCatalogView(rows: ReadonlyMap<string, DishWithRestaurant>): {
  dishes: Map<string, Dish>;
  restaurants: Map<string, Restaurant>;
} {
  const dishMap = new Map<string, Dish>();
  const restaurantMap = new Map<string, Restaurant>();
  for (const { dish, restaurant } of rows.values()) {
    dishMap.set(dish.id, dish);
    restaurantMap.set(restaurant.id, restaurant);
  }
  return { dishes: dishMap, restaurants: restaurantMap };
}
