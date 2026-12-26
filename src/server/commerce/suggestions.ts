import { and, desc, eq, inArray } from 'drizzle-orm';

import { CatalogNotReadyError } from '../catalog/service.js';
import { carts, orderItems, orders } from '../db/schema.js';
import type { Catalog } from '../domain/catalog.js';
import { estimateEta } from '../domain/eta.js';
import type { DishSummaryDto, RestaurantSummaryDto } from '../domain/projections.js';
import { safeText, toDishSummary, toRestaurantSummary } from '../domain/projections.js';
import { mergeAllergens } from '../domain/allergens.js';
import { stricterDiet } from '../domain/diet.js';
import { evaluateDish } from '../domain/safety.js';
import type { City, Cuisine, Diet, Dish, Restaurant } from '../domain/types.js';
import type { CommerceDeps } from './context.js';
import { DomainError } from './errors.js';
import type { MenuService } from './menu.js';
import type { ShopperState } from './profile.js';
import { loadShopper } from './profile.js';

/**
 * M7A suggestions: time-of-day picks and picks from the user's own order history.
 *
 * Every suggestion passes the same hard rules as search, re-checked now: the profile city and
 * diet, allergens, the restaurant's is_open flag, the order's spending limit and the profile
 * default budget. Suggestions are read-only; adding a dish goes through the normal cart and
 * checkout, and nothing is ever ordered automatically.
 */

export type MealSlot = 'breakfast' | 'lunch' | 'snacks' | 'dinner' | 'late_night';

/** All six catalogue cities are in India (IST, no daylight saving). */
export const CITY_TIMEZONE: Readonly<Record<City, string>> = {
  Bengaluru: 'Asia/Kolkata',
  Chennai: 'Asia/Kolkata',
  Delhi: 'Asia/Kolkata',
  Hyderabad: 'Asia/Kolkata',
  Mumbai: 'Asia/Kolkata',
  Pune: 'Asia/Kolkata',
};

/**
 * Cuisines Twiggy suggests per meal time. This is Twiggy's own editorial mapping at the cuisine
 * level: the catalogue has no meal tags, so no dish is claimed to be a "breakfast dish".
 * Late night uses every cuisine but only restaurants whose listed hours cover the time.
 */
export const SLOT_CUISINES: Readonly<Record<MealSlot, readonly Cuisine[]>> = {
  breakfast: ['South Indian', 'Healthy'],
  lunch: ['North Indian', 'South Indian', 'Biryani'],
  snacks: ['Street Food', 'Desserts'],
  dinner: ['North Indian', 'Biryani', 'Chinese', 'Seafood'],
  late_night: [],
};

export const SLOT_LABEL: Readonly<Record<MealSlot, string>> = {
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  snacks: 'Evening snacks',
  dinner: 'Dinner',
  late_night: 'Late night',
};

/** Local wall-clock time in a time zone. */
export function localTime(now: Date, timeZone: string): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return { hour: get('hour'), minute: get('minute') };
}

/** breakfast 06:00–10:59, lunch 11:00–15:59, snacks 16:00–18:59, dinner 19:00–22:59, else late night. */
export function mealSlot(hour: number): MealSlot {
  if (hour >= 6 && hour < 11) return 'breakfast';
  if (hour >= 11 && hour < 16) return 'lunch';
  if (hour >= 16 && hour < 19) return 'snacks';
  if (hour >= 19 && hour < 23) return 'dinner';
  return 'late_night';
}

/** Whether listed hours like "10:00-23:00" or "18:00-02:00" cover a local time; null if unparseable. */
export function openByListedHours(listed: string, hour: number, minute: number): boolean | null {
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(listed.trim());
  if (!m) return null;
  const open = Number(m[1]) * 60 + Number(m[2]);
  const close = Number(m[3]) * 60 + Number(m[4]);
  const t = hour * 60 + minute;
  if (open === close) return true;
  return open < close ? t >= open && t < close : t >= open || t < close;
}

export interface SuggestedDish {
  dish: DishSummaryDto;
  restaurant: RestaurantSummaryDto;
  /** Why this dish is suggested, in plain words. */
  reason: string;
}

export interface TimeSuggestionsDto {
  slot: MealSlot;
  label: string;
  local_time: string;
  timezone: string;
  cuisines: Cuisine[];
  basis: string;
  dishes: SuggestedDish[];
  /** Set when nothing fits: why (e.g. no restaurant lists hours covering the time). */
  note: string | null;
}

export interface HistoryDto {
  enabled: boolean;
  delivered_orders: number;
  top_dishes: { dish_id: string; name: string; restaurant_name: string; times: number }[];
  top_cuisines: { cuisine: string; orders: number }[];
  top_restaurants: { restaurant_id: string; name: string; orders: number }[];
  recent_orders: { order_id: string; placed_at: string; restaurant_name: string; items: string }[];
  /** Average catalogue spice level of delivered dishes, only with at least 3 dish lines. */
  spice: { average: number; lines: number } | null;
  suggestions: SuggestedDish[];
  /** Previously ordered dishes left out now (diet, allergens, closed, other city, budget). */
  excluded: number;
}

const MAX_ORDERS = 50;

export class SuggestionService {
  constructor(
    private readonly deps: CommerceDeps,
    private readonly catalog: { current(): Catalog },
    private readonly menus: MenuService,
  ) {}

  /**
   * A1-04: diet and allergen conflicts for these dishes under the profile tightened by
   * restrictions stated in a Genie conversation (they can only add). Same rules as search, cart
   * and checkout (evaluateDish): recorded allergens, egg veg_type, name keywords, and
   * ALLERGEN_UNVERIFIABLE for allergens the catalogue does not record. An unknown dish conflicts.
   */
  async restrictionConflicts(
    userId: string,
    dishIds: readonly string[],
    extra: { allergens: readonly string[]; diet: Diet | null },
  ): Promise<Map<string, string[]>> {
    const shopper = await loadShopper(this.deps.db.orm, userId, null);
    const profile = {
      ...shopper.profile,
      diet: extra.diet ? stricterDiet(shopper.profile.diet, extra.diet) : shopper.profile.diet,
      allergens: mergeAllergens(shopper.profile.allergens, extra.allergens),
    };
    const catalog = this.#catalog();
    const out = new Map<string, string[]>();
    for (const id of new Set(dishIds)) {
      const dish = catalog.dishes.get(id);
      const restaurant = dish ? catalog.restaurants.get(dish.restaurantId) : undefined;
      const reasons = evaluateDish(profile, dish, restaurant, id)
        .violations.filter((v) =>
          ['DIET_CONFLICT', 'ALLERGEN_CONFLICT', 'ALLERGEN_UNVERIFIABLE', 'NOT_FOUND'].includes(
            v.code,
          ),
        )
        .map((v) => v.message);
      if (reasons.length) out.set(id, reasons);
    }
    return out;
  }

  /** A1-04: the profile's own allergen terms and diet (to tell what a conversation adds). */
  async profileRestrictions(userId: string): Promise<{ allergens: string[]; diet: Diet }> {
    const { profile } = await loadShopper(this.deps.db.orm, userId, null);
    return {
      allergens: [...profile.allergens.tracked, ...profile.allergens.untracked.map((u) => u.term)],
      diet: profile.diet,
    };
  }

  /** Time-of-day picks for the user's city, through the same search as every other path. */
  async forTime(userId: string): Promise<TimeSuggestionsDto> {
    const shopper = await loadShopper(this.deps.db.orm, userId, null);
    const timezone = CITY_TIMEZONE[shopper.profile.city];
    const { hour, minute } = localTime(this.deps.clock(), timezone);
    const slot = mealSlot(hour);
    const cuisines = [...SLOT_CUISINES[slot]];
    const budget = shopper.profile.defaultBudgetPaise;
    const maxPrice = budget === null ? undefined : Math.max(1, Math.floor(budget / 100));
    const searches = cuisines.length ? cuisines.map((c) => ({ cuisine: c })) : [{}];
    const dishes: SuggestedDish[] = [];
    for (const extra of searches) {
      const out = await this.menus.search(userId, {
        ...extra,
        sort: 'rating',
        limit: 4,
        dishes_per_restaurant: 2,
        ...(maxPrice ? { max_price_inr: maxPrice } : {}),
      });
      for (const r of out.results) {
        if (openByListedHours(r.restaurant.listed_hours, hour, minute) === false) continue;
        for (const d of r.matching_dishes) {
          dishes.push({
            dish: d,
            restaurant: r.restaurant,
            reason:
              slot === 'late_night'
                ? `Open now by its listed hours (${r.restaurant.listed_hours})`
                : `${r.restaurant.cuisine}, a cuisine Twiggy suggests for ${SLOT_LABEL[slot].toLowerCase()}`,
          });
        }
      }
    }
    dishes.sort((a, b) => b.dish.rating - a.dish.rating || a.dish.price_inr - b.dish.price_inr);
    let note: string | null = null;
    if (dishes.length === 0) {
      const city = this.#catalog().restaurantsByCity.get(shopper.profile.city) ?? [];
      const openNow = city.filter((r) => openByListedHours(r.openHours, hour, minute) !== false);
      const earliest = city
        .map((r) => /^(\d{2}:\d{2})-/.exec(r.openHours)?.[1])
        .filter((v): v is string => v !== undefined)
        .sort()[0];
      note =
        openNow.length === 0 && earliest
          ? `No restaurant in ${shopper.profile.city} lists hours covering ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}; the earliest listed opening is ${earliest}.`
          : 'Nothing in these cuisines fits your diet, allergies and budget right now.';
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    return {
      slot,
      label: SLOT_LABEL[slot],
      local_time: `${pad(hour)}:${pad(minute)}`,
      timezone,
      cuisines,
      basis:
        'Meal times use your city’s local time. The cuisine-to-meal mapping is Twiggy’s own suggestion; the catalogue has no meal tags.',
      dishes: dishes.slice(0, 6),
      note,
    };
  }

  /** Picks from this user's own delivered orders, revalidated against today's rules. */
  async fromHistory(userId: string): Promise<HistoryDto> {
    const shopper = await loadShopper(this.deps.db.orm, userId, null);
    const empty: HistoryDto = {
      enabled: shopper.useOrderHistory,
      delivered_orders: 0,
      top_dishes: [],
      top_cuisines: [],
      top_restaurants: [],
      recent_orders: [],
      spice: null,
      suggestions: [],
      excluded: 0,
    };
    if (!shopper.useOrderHistory) return empty;
    const catalog = this.#catalog();
    // Only this user's orders: the user id comes from the authenticated session.
    const rows = await this.deps.db.orm
      .select({ id: orders.id, restaurantId: orders.restaurantId, placedAt: orders.placedAt })
      .from(orders)
      .where(and(eq(orders.userId, userId), eq(orders.status, 'DELIVERED')))
      .orderBy(desc(orders.placedAt), desc(orders.id))
      .limit(MAX_ORDERS);
    if (rows.length === 0) return empty;
    const lines = await this.deps.db.orm
      .select({
        orderId: orderItems.orderId,
        dishId: orderItems.dishId,
        name: orderItems.dishName,
        quantity: orderItems.quantity,
      })
      .from(orderItems)
      .where(
        inArray(
          orderItems.orderId,
          rows.map((r) => r.id),
        ),
      );

    const restName = (id: string) => safeText(catalog.restaurants.get(id)?.name ?? 'a restaurant');
    const dishCount = new Map<
      string,
      { name: string; restaurantId: string; times: number; last: Date }
    >();
    const restCount = new Map<string, number>();
    const cuisineCount = new Map<string, number>();
    let spiceSum = 0;
    let spiceLines = 0;
    for (const o of rows) {
      restCount.set(o.restaurantId, (restCount.get(o.restaurantId) ?? 0) + 1);
      const cuisine = catalog.restaurants.get(o.restaurantId)?.cuisine;
      if (cuisine) cuisineCount.set(cuisine, (cuisineCount.get(cuisine) ?? 0) + 1);
      for (const l of lines.filter((x) => x.orderId === o.id)) {
        const prev = dishCount.get(l.dishId);
        dishCount.set(l.dishId, {
          name: safeText(l.name),
          restaurantId: o.restaurantId,
          times: (prev?.times ?? 0) + 1,
          last: prev && prev.last > o.placedAt ? prev.last : o.placedAt,
        });
        const spice = catalog.dishes.get(l.dishId)?.spiceLevel;
        if (spice !== undefined) {
          spiceSum += spice;
          spiceLines++;
        }
      }
    }
    const byCount = <T>(m: Map<string, T>, n: (v: T) => number) =>
      [...m.entries()].sort((a, b) => n(b[1]) - n(a[1]) || (a[0] < b[0] ? -1 : 1));

    const cap = await this.#priceCapPaise(shopper);
    const suggestions: SuggestedDish[] = [];
    let excluded = 0;
    const take = (dish: Dish | undefined, restaurant: Restaurant | undefined, reason: string) => {
      const checked = this.#revalidate(shopper, dish, restaurant, cap);
      if (!checked) return false;
      suggestions.push({ ...checked, reason });
      return true;
    };
    for (const [dishId, v] of byCount(dishCount, (v) => v.times)) {
      if (suggestions.length >= 4) break;
      const dish = catalog.dishes.get(dishId);
      const ok = take(
        dish,
        dish ? catalog.restaurants.get(dish.restaurantId) : undefined,
        `You ordered this ${v.times === 1 ? 'once' : `${v.times} times`} before (last on ${v.last.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: CITY_TIMEZONE[shopper.profile.city] })})`,
      );
      if (!ok) excluded++;
    }
    // Fill from the restaurants the user orders from most: their best-rated compatible dish
    // that the user has not ordered yet.
    for (const [restaurantId, times] of byCount(restCount, (n) => n)) {
      if (suggestions.length >= 4) break;
      const restaurant = catalog.restaurants.get(restaurantId);
      const fresh = [...(catalog.dishesByRestaurant.get(restaurantId) ?? [])]
        .filter((d) => !dishCount.has(d.id))
        .sort((a, b) => b.rating - a.rating || a.id.localeCompare(b.id));
      for (const d of fresh) {
        if (
          take(
            d,
            restaurant,
            `New for you at ${restName(restaurantId)}, which you ordered from ${times === 1 ? 'once' : `${times} times`}`,
          )
        )
          break;
      }
    }

    return {
      enabled: true,
      delivered_orders: rows.length,
      top_dishes: byCount(dishCount, (v) => v.times)
        .slice(0, 5)
        .map(([id, v]) => ({
          dish_id: id,
          name: v.name,
          restaurant_name: restName(v.restaurantId),
          times: v.times,
        })),
      top_cuisines: byCount(cuisineCount, (n) => n)
        .slice(0, 3)
        .map(([cuisine, n]) => ({ cuisine, orders: n })),
      top_restaurants: byCount(restCount, (n) => n)
        .slice(0, 3)
        .map(([id, n]) => ({ restaurant_id: id, name: restName(id), orders: n })),
      recent_orders: rows.slice(0, 3).map((o) => ({
        order_id: o.id,
        placed_at: o.placedAt.toISOString(),
        restaurant_name: restName(o.restaurantId),
        items: lines
          .filter((l) => l.orderId === o.id)
          .map((l) => `${l.quantity}× ${safeText(l.name)}`)
          .join(', '),
      })),
      spice:
        spiceLines >= 3
          ? { average: Math.round((spiceSum / spiceLines) * 10) / 10, lines: spiceLines }
          : null,
      suggestions,
      excluded,
    };
  }

  /** The order's spending limit, else the profile default budget (a dish above it is left out). */
  async #priceCapPaise(shopper: ShopperState): Promise<number | null> {
    const [cart] = await this.deps.db.orm
      .select({ limitPaise: carts.explicitLimitPaise })
      .from(carts)
      .where(eq(carts.userId, shopper.userId));
    const caps = [cart?.limitPaise ?? null, shopper.profile.defaultBudgetPaise].filter(
      (v): v is number => v !== null,
    );
    return caps.length ? Math.min(...caps) : null;
  }

  #revalidate(
    shopper: ShopperState,
    dish: Dish | undefined,
    restaurant: Restaurant | undefined,
    capPaise: number | null,
  ): Omit<SuggestedDish, 'reason'> | null {
    if (!dish || !restaurant) return null; // no longer in the catalogue
    if (restaurant.city !== shopper.profile.city || !restaurant.isOpen) return null;
    if (capPaise !== null && dish.pricePaise > capPaise) return null;
    const evaluation = evaluateDish(shopper.profile, dish, restaurant);
    if (!evaluation.compatible) return null;
    const basis =
      shopper.address.basis === 'profile_address' ? 'profile_address' : 'city_centre_assumed';
    const eta = estimateEta({
      prepMinutes: dish.prepMinutes,
      restaurant: restaurant.location,
      origin: { lat: shopper.address.lat, lng: shopper.address.lng },
      basis,
    });
    return {
      dish: toDishSummary(dish, evaluation, eta),
      restaurant: toRestaurantSummary(restaurant, eta.distanceKm),
    };
  }

  #catalog(): Catalog {
    try {
      return this.catalog.current();
    } catch (err) {
      if (err instanceof CatalogNotReadyError) {
        throw new DomainError(
          'SERVICE_UNAVAILABLE',
          'The catalogue is loading; try again shortly.',
        );
      }
      throw err;
    }
  }
}
