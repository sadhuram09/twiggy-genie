import { boundingBoxCentre } from './eta.js';
import type { City, Dish, GeoPoint, Restaurant } from './types.js';
import { CITIES } from './types.js';

/**
 * Immutable, validated in-memory catalogue snapshot (restaurants + dishes).
 * Built from the database (production) or from validated dataset records (tests and
 * ingestion checks); both paths produce identical snapshots. Mutable state (carts,
 * orders, profiles) is never stored here.
 */
export class CatalogIntegrityError extends Error {
  override readonly name = 'CatalogIntegrityError';
}

export interface Catalog {
  readonly version: string;
  readonly restaurants: ReadonlyMap<string, Restaurant>;
  readonly dishes: ReadonlyMap<string, Dish>;
  readonly dishesByRestaurant: ReadonlyMap<string, readonly Dish[]>;
  readonly restaurantsByCity: ReadonlyMap<City, readonly Restaurant[]>;
  /** Assumed centre per city: midpoint of its restaurants' bounding box. */
  readonly cityCentres: ReadonlyMap<City, GeoPoint>;
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function buildCatalog(
  restaurants: readonly Restaurant[],
  dishes: readonly Dish[],
  version: string,
): Catalog {
  const restaurantMap = new Map<string, Restaurant>();
  for (const r of [...restaurants].sort(byId)) {
    if (restaurantMap.has(r.id)) throw new CatalogIntegrityError(`duplicate restaurant ${r.id}`);
    restaurantMap.set(r.id, toRestaurant(r));
  }
  const dishMap = new Map<string, Dish>();
  const grouped = new Map<string, Dish[]>();
  for (const d of [...dishes].sort(byId)) {
    if (dishMap.has(d.id)) throw new CatalogIntegrityError(`duplicate dish ${d.id}`);
    if (!restaurantMap.has(d.restaurantId)) {
      throw new CatalogIntegrityError(
        `dish ${d.id} references unknown restaurant ${d.restaurantId}`,
      );
    }
    const frozen = toDish(d);
    dishMap.set(d.id, frozen);
    const list = grouped.get(d.restaurantId) ?? [];
    list.push(frozen);
    grouped.set(d.restaurantId, list);
  }
  const byCity = new Map<City, Restaurant[]>();
  const centres = new Map<City, GeoPoint>();
  for (const city of CITIES) {
    const list = [...restaurantMap.values()].filter((r) => r.city === city);
    if (list.length === 0) continue;
    byCity.set(city, list);
    centres.set(city, Object.freeze(boundingBoxCentre(list.map((r) => r.location))));
  }
  return Object.freeze({
    version,
    restaurants: restaurantMap,
    dishes: dishMap,
    dishesByRestaurant: grouped,
    restaurantsByCity: byCity,
    cityCentres: centres,
  });
}

/**
 * Explicit field-by-field copies. Inputs may be wider records (e.g. ingestion records that
 * carry the untrusted `descriptionRaw`); a spread would smuggle those fields into the
 * catalogue at runtime, so only the declared domain fields are copied.
 */
function toRestaurant(r: Restaurant): Restaurant {
  return Object.freeze({
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    location: Object.freeze({ lat: r.location.lat, lng: r.location.lng }),
    rating: r.rating,
    priceBand: r.priceBand,
    isOpen: r.isOpen,
    openHours: r.openHours,
  });
}

function toDish(d: Dish): Dish {
  return Object.freeze({
    id: d.id,
    restaurantId: d.restaurantId,
    name: d.name,
    vegType: d.vegType,
    jainFriendly: d.jainFriendly,
    spiceLevel: d.spiceLevel,
    allergens: Object.freeze([...d.allergens]),
    pricePaise: d.pricePaise,
    prepMinutes: d.prepMinutes,
    rating: d.rating,
  });
}

export function catalogStats(catalog: Catalog): {
  restaurants: number;
  dishes: number;
  cities: number;
} {
  return {
    restaurants: catalog.restaurants.size,
    dishes: catalog.dishes.size,
    cities: catalog.restaurantsByCity.size,
  };
}
