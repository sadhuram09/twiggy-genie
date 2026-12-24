import { eq } from 'drizzle-orm';

import { CatalogNotReadyError } from '../catalog/service.js';
import { carts } from '../db/schema.js';
import type { Catalog } from '../domain/catalog.js';
import { ETA_MODEL, estimateEta } from '../domain/eta.js';
import type { DishSummaryDto, RestaurantSummaryDto } from '../domain/projections.js';
import { toDishSummary, toRestaurantSummary } from '../domain/projections.js';
import { evaluateDish } from '../domain/safety.js';
import type { SearchInput, SearchOutput } from '../domain/search.js';
import { searchCatalog } from '../domain/search.js';
import type { CommerceDeps } from './context.js';
import { DomainError } from './errors.js';
import type { ShopperState } from './profile.js';
import { loadShopper } from './profile.js';

/**
 * Read-only discovery (search and menus). These use the in-memory catalogue for speed; they
 * are advisory. Every mutation (cart, preview, placement) re-reads PostgreSQL, so a stale
 * cache can never put an unsafe or mispriced dish into an order.
 */
export interface MenuDto {
  restaurant: RestaurantSummaryDto;
  eta_basis: { address_basis: string; model: string; estimate_only: true };
  dishes: DishSummaryDto[];
  counts: { total: number; compatible: number };
  notices: string[];
}

export class MenuService {
  constructor(
    private readonly deps: CommerceDeps,
    private readonly catalog: { current(): Catalog },
  ) {}

  async search(userId: string, input: SearchInput): Promise<SearchOutput> {
    const catalog = this.#catalog();
    const shopper = await loadShopper(this.deps.db.orm, userId, null);
    // An explicit spending limit stated for this order caps the per-dish price: a dish that
    // alone exceeds it can never be ordered, so it is not offered (the cap only tightens).
    const [cart] = await this.deps.db.orm
      .select({ limitPaise: carts.explicitLimitPaise })
      .from(carts)
      .where(eq(carts.userId, userId));
    const capInr =
      cart?.limitPaise !== null && cart?.limitPaise !== undefined
        ? Math.max(1, Math.floor(cart.limitPaise / 100))
        : null;
    const capped =
      capInr !== null && (input.max_price_inr === undefined || input.max_price_inr > capInr);
    const out = searchCatalog(
      { catalog, profile: shopper.profile, origin: originOf(shopper) },
      capped ? { ...input, max_price_inr: capInr } : input,
    );
    if (capInr !== null) {
      out.notices.push(
        `Your spending limit for this order is ₹${(cart!.limitPaise! / 100).toFixed(2)}; dishes above it are not shown.`,
      );
      if (out.empty_reason && capped) {
        // Relaxing the price filter cannot get past the user's own limit; don't offer it.
        out.empty_reason.relaxation_options = out.empty_reason.relaxation_options.filter(
          (o) => o.filter !== 'max_price_inr',
        );
      }
    }
    return out;
  }

  async menu(userId: string, restaurantId: string, compatibleOnly: boolean): Promise<MenuDto> {
    const catalog = this.#catalog();
    const restaurant = catalog.restaurants.get(restaurantId);
    if (!restaurant) throw new DomainError('NOT_FOUND', `Restaurant ${restaurantId} not found`);
    const shopper = await loadShopper(this.deps.db.orm, userId, null);
    const origin = { lat: shopper.address.lat, lng: shopper.address.lng };
    const inCity = restaurant.city === shopper.profile.city;
    const all = (catalog.dishesByRestaurant.get(restaurant.id) ?? []).map((dish) => {
      const evaluation = evaluateDish(shopper.profile, dish, restaurant);
      const eta = inCity
        ? estimateEta({
            prepMinutes: dish.prepMinutes,
            restaurant: restaurant.location,
            origin,
            basis: shopper.address.basis,
          })
        : null;
      return toDishSummary(dish, evaluation, eta);
    });
    const notices: string[] = [];
    if (!restaurant.isOpen) notices.push('This restaurant is closed and cannot take orders.');
    if (!inCity) {
      notices.push(
        `This restaurant is in ${restaurant.city}; your delivery city is ${shopper.profile.city}.`,
      );
    }
    if (shopper.address.basis === 'city_centre_assumed') {
      notices.push('ETAs are estimated from the assumed city centre.');
    }
    for (const u of shopper.profile.allergens.untracked) {
      notices.push(
        `The catalogue does not record ${u.term.replace(/_/g, ' ')}; no dish here can be confirmed free of it.`,
      );
    }
    const distance = inCity
      ? estimateEta({
          prepMinutes: 0,
          restaurant: restaurant.location,
          origin,
          basis: shopper.address.basis,
        }).distanceKm
      : null;
    return {
      restaurant: toRestaurantSummary(restaurant, distance),
      eta_basis: {
        address_basis: shopper.address.basis,
        model: ETA_MODEL.description,
        estimate_only: true,
      },
      dishes: compatibleOnly ? all.filter((d) => d.compatible) : all,
      counts: { total: all.length, compatible: all.filter((d) => d.compatible).length },
      notices,
    };
  }

  #catalog(): Catalog {
    try {
      return this.catalog.current();
    } catch (error) {
      if (error instanceof CatalogNotReadyError) {
        throw new DomainError('CATALOG_NOT_READY', 'The catalogue is loading. Try again shortly.');
      }
      throw error;
    }
  }
}

function originOf(s: ShopperState): { lat: number; lng: number } | null {
  return s.address.basis === 'profile_address' ? { lat: s.address.lat, lng: s.address.lng } : null;
}
