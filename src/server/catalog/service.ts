import { desc } from 'drizzle-orm';

import type { Database, Orm } from '../db/client.js';
import { catalogImports, dishes, restaurants } from '../db/schema.js';
import type { Catalog } from '../domain/catalog.js';
import { buildCatalog } from '../domain/catalog.js';
import type { AllergenToken, Dish, Restaurant } from '../domain/types.js';
import { isAllergenToken } from '../domain/types.js';

/**
 * In-memory catalogue cache over PostgreSQL (the source of truth).
 *
 * Lifecycle: uninitialized → loading → ready (or failed). `current()` throws unless ready, so
 * no caller ever sees a partially built catalogue. A refresh builds a complete new snapshot
 * in a single REPEATABLE READ snapshot and swaps it atomically; on failure the previous
 * snapshot stays in service. Only immutable catalogue data is cached; carts, orders and
 * profiles are always read from the database.
 *
 * Staleness rule: the cache serves search and menu reads. Checkout (M2) must re-read each
 * dish's price and its restaurant's is_open inside the order transaction, so a stale cache
 * can never bypass checkout validation.
 */
export type CatalogState = 'uninitialized' | 'loading' | 'ready' | 'failed';

export class CatalogNotReadyError extends Error {
  override readonly name = 'CatalogNotReadyError';
}

export class CatalogService {
  #state: CatalogState = 'uninitialized';
  #catalog: Catalog | null = null;
  #inflight: Promise<Catalog> | null = null;

  constructor(private readonly db: Database) {}

  get state(): CatalogState {
    return this.#state;
  }

  current(): Catalog {
    if (!this.#catalog) throw new CatalogNotReadyError(`catalogue is ${this.#state}`);
    return this.#catalog;
  }

  /** Loads (or reloads) the catalogue. Concurrent callers share one load. */
  async load(): Promise<Catalog> {
    if (this.#inflight) return this.#inflight;
    if (!this.#catalog) this.#state = 'loading';
    this.#inflight = loadCatalogFromDatabase(this.db)
      .then((catalog) => {
        this.#catalog = catalog;
        this.#state = 'ready';
        return catalog;
      })
      .catch((error: unknown) => {
        if (!this.#catalog) this.#state = 'failed';
        throw error;
      })
      .finally(() => {
        this.#inflight = null;
      });
    return this.#inflight;
  }

  /** Reloads only when a newer catalogue import exists. Returns true if it reloaded. */
  async refreshIfChanged(): Promise<boolean> {
    const latest = await latestImportVersion(this.db.orm);
    if (this.#catalog && latest === this.#catalog.version) return false;
    await this.load();
    return true;
  }
}

async function latestImportVersion(orm: Pick<Orm, 'select'>): Promise<string> {
  const [row] = await orm
    .select({ id: catalogImports.id, sha: catalogImports.datasetSha256 })
    .from(catalogImports)
    .orderBy(desc(catalogImports.id))
    .limit(1);
  return row ? `import-${row.id}:${row.sha.slice(0, 12)}` : 'empty';
}

export async function loadCatalogFromDatabase(db: Database): Promise<Catalog> {
  return db.orm.transaction(
    async (tx) => {
      const version = await latestImportVersion(tx);
      const rRows = await tx
        .select({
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
        })
        .from(restaurants);
      const dRows = await tx.select().from(dishes);
      if (rRows.length === 0)
        throw new CatalogNotReadyError('catalogue is empty; run pnpm db:seed');

      const rs: Restaurant[] = rRows.map((r) => ({
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        location: { lat: r.lat, lng: r.lng },
        rating: r.rating,
        priceBand: r.priceBand,
        isOpen: r.isOpen,
        openHours: r.openHours,
      }));
      const ds: Dish[] = dRows.map((d) => ({
        id: d.id,
        restaurantId: d.restaurantId,
        name: d.name,
        vegType: d.vegType,
        jainFriendly: d.jainFriendly,
        spiceLevel: d.spiceLevel,
        allergens: d.allergens.map((a): AllergenToken => {
          // The DB check constraint guarantees this; re-validated so a bad row fails loudly.
          if (!isAllergenToken(a)) throw new CatalogNotReadyError(`dish ${d.id}: bad allergen`);
          return a;
        }),
        pricePaise: d.pricePaise,
        prepMinutes: d.prepMinutes,
        rating: d.rating,
      }));
      return buildCatalog(rs, ds, version);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
