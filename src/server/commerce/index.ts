import { IdempotencyService } from './idempotency.js';
import { AuthService } from '../auth/service.js';
import type { Database } from '../db/client.js';
import type { Catalog } from '../domain/catalog.js';
import type { ApiServices } from '../http/api.js';
import { CartService } from './cart.js';
import { CheckoutService } from './checkout.js';
import type { Clock, CommerceConfig } from './context.js';
import { DEFAULT_COMMERCE_CONFIG } from './context.js';
import { MenuService } from './menu.js';
import { OrderService } from './orders.js';
import { ProfileService } from './profile.js';
import { SuggestionService } from './suggestions.js';

/** Wires the domain services once; REST (M2) and MCP (M3) share these same instances. */
export function createCommerceServices(input: {
  db: Database;
  catalog: { current(): Catalog };
  clock?: Clock;
  config?: Partial<CommerceConfig>;
}): ApiServices {
  const deps = {
    db: input.db,
    clock: input.clock ?? (() => new Date()),
    config: { ...DEFAULT_COMMERCE_CONFIG, ...input.config },
  };
  const menus = new MenuService(deps, input.catalog);
  return {
    auth: new AuthService(deps),
    profiles: new ProfileService(deps),
    menus,
    suggestions: new SuggestionService(deps, input.catalog, menus),
    carts: new CartService(deps),
    checkout: new CheckoutService(deps),
    orders: new OrderService(deps),
    idempotency: new IdempotencyService(deps),
  };
}
