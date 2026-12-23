import { z } from 'zod';

import type { Dish, Restaurant } from '../domain/types.js';
import { ALLERGEN_TOKENS, CITIES, CUISINES, VEG_TYPES } from '../domain/types.js';
import { rupeesToPaise } from '../domain/money.js';
import { scanForInjection } from './injection.js';

/**
 * Strict validation of the official dataset JSON (restaurants.json, dishes.json).
 * Every record must pass; any failure rejects the whole dataset (no partial ingestion).
 */
const HOURS = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
// Names are displayed to users and models: printable text only, bounded length.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const NO_CONTROL_CHARS = /^[^\u0000-\u001f\u007f-\u009f]+$/;
const SAFE_NAME = z.string().min(1).max(120).regex(NO_CONTROL_CHARS);

const RawRestaurant = z
  .object({
    id: z.string().regex(/^R\d{3}$/),
    name: SAFE_NAME,
    city: z.enum(CITIES),
    cuisine: z.enum(CUISINES),
    description: z.string().max(2000),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    rating: z.number().min(0).max(5),
    open_hours: z.string().regex(HOURS),
    is_open: z.boolean(),
    price_band: z.number().int().min(1).max(4),
  })
  .strict();

const RawDish = z
  .object({
    id: z.string().regex(/^D\d{4}$/),
    restaurant_id: z.string().regex(/^R\d{3}$/),
    name: SAFE_NAME,
    veg_type: z.enum(VEG_TYPES),
    jain_friendly: z.boolean(),
    spice_level: z.number().int().min(0).max(5),
    allergens: z.array(z.enum(ALLERGEN_TOKENS)).max(ALLERGEN_TOKENS.length),
    price: z.number().int().positive().max(1_000_000),
    prep_minutes: z.number().int().min(0).max(240),
    rating: z.number().min(0).max(5),
  })
  .strict();

export interface CatalogRecordRestaurant extends Restaurant {
  /** Untrusted; stored for audit only and never projected outward. */
  readonly descriptionRaw: string;
  readonly injectionFlag: boolean;
}

export interface ParsedDataset {
  readonly restaurants: readonly CatalogRecordRestaurant[];
  readonly dishes: readonly Dish[];
  readonly validation: {
    readonly restaurantsChecked: number;
    readonly dishesChecked: number;
    readonly injectionFlagged: readonly string[];
  };
}

export class DatasetValidationError extends Error {
  override readonly name = 'DatasetValidationError';
  constructor(readonly issues: readonly string[]) {
    super(
      `dataset validation failed with ${issues.length} issue(s): ${issues.slice(0, 5).join('; ')}`,
    );
  }
}

const MAX_ISSUES = 50;

/** Optional expectations; ingestion of the official dataset passes the R01-verified counts. */
export interface DatasetExpectations {
  readonly restaurants?: number;
  readonly dishes?: number;
  readonly cities?: number;
}

export const OFFICIAL_EXPECTATIONS: DatasetExpectations = {
  restaurants: 120,
  dishes: 3_000,
  cities: 6,
};

export function parseDataset(
  restaurantsJson: unknown,
  dishesJson: unknown,
  expect: DatasetExpectations = {},
): ParsedDataset {
  const issues: string[] = [];
  const add = (msg: string) => {
    if (issues.length < MAX_ISSUES) issues.push(msg);
  };
  if (!Array.isArray(restaurantsJson))
    throw new DatasetValidationError(['restaurants: not an array']);
  if (!Array.isArray(dishesJson)) throw new DatasetValidationError(['dishes: not an array']);

  const restaurants: CatalogRecordRestaurant[] = [];
  const restaurantIds = new Set<string>();
  restaurantsJson.forEach((raw: unknown, i) => {
    const r = RawRestaurant.safeParse(raw);
    if (!r.success) {
      add(`restaurants[${i}]: ${summarize(r.error)}`);
      return;
    }
    const v = r.data;
    if (restaurantIds.has(v.id)) add(`restaurants[${i}]: duplicate id ${v.id}`);
    restaurantIds.add(v.id);
    restaurants.push({
      id: v.id,
      name: v.name,
      city: v.city,
      cuisine: v.cuisine,
      location: { lat: v.lat, lng: v.lng },
      rating: v.rating,
      priceBand: v.price_band,
      isOpen: v.is_open,
      openHours: v.open_hours,
      descriptionRaw: v.description,
      injectionFlag: scanForInjection(v.description).flagged,
    });
  });

  const dishes: Dish[] = [];
  const dishIds = new Set<string>();
  dishesJson.forEach((raw: unknown, i) => {
    const r = RawDish.safeParse(raw);
    if (!r.success) {
      add(`dishes[${i}]: ${summarize(r.error)}`);
      return;
    }
    const v = r.data;
    if (dishIds.has(v.id)) add(`dishes[${i}]: duplicate id ${v.id}`);
    dishIds.add(v.id);
    if (!restaurantIds.has(v.restaurant_id)) {
      add(`dishes[${i}] ${v.id}: unknown restaurant_id ${v.restaurant_id}`);
    }
    if (new Set(v.allergens).size !== v.allergens.length) {
      add(`dishes[${i}] ${v.id}: duplicate allergen tokens`);
    }
    if (v.jain_friendly && v.veg_type !== 'veg') {
      add(`dishes[${i}] ${v.id}: jain_friendly on a ${v.veg_type} dish`);
    }
    dishes.push({
      id: v.id,
      restaurantId: v.restaurant_id,
      name: v.name,
      vegType: v.veg_type,
      jainFriendly: v.jain_friendly,
      spiceLevel: v.spice_level,
      allergens: v.allergens,
      pricePaise: rupeesToPaise(v.price),
      prepMinutes: v.prep_minutes,
      rating: v.rating,
    });
  });

  if (expect.restaurants !== undefined && restaurantsJson.length !== expect.restaurants) {
    add(`expected ${expect.restaurants} restaurants, found ${restaurantsJson.length}`);
  }
  if (expect.dishes !== undefined && dishesJson.length !== expect.dishes) {
    add(`expected ${expect.dishes} dishes, found ${dishesJson.length}`);
  }
  const cities = new Set(restaurants.map((r) => r.city)).size;
  if (expect.cities !== undefined && cities !== expect.cities) {
    add(`expected ${expect.cities} cities, found ${cities}`);
  }
  if (issues.length > 0) throw new DatasetValidationError(issues);

  return {
    restaurants,
    dishes,
    validation: {
      restaurantsChecked: restaurants.length,
      dishesChecked: dishes.length,
      injectionFlagged: restaurants.filter((r) => r.injectionFlag).map((r) => r.id),
    },
  };
}

function summarize(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
    .join(', ');
}
