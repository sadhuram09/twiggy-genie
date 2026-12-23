import { count, sql } from 'drizzle-orm';

import type { Database } from '../db/client.js';
import { catalogImports, dishes, restaurants } from '../db/schema.js';
import type { ParsedDataset } from './dataset.js';

/**
 * Transactional, idempotent catalogue ingestion.
 *  - touches ONLY restaurants, dishes and catalog_imports (never users, carts or orders)
 *  - upserts by original dataset id; rows whose values are unchanged are not rewritten
 *  - verifies afterwards that the database holds exactly the dataset's ids, else rolls back
 *  - concurrent runs are serialised by a transaction-scoped advisory lock
 */
export interface IngestSummary {
  readonly datasetSha256: string;
  readonly importId: number;
  readonly restaurants: {
    readonly total: number;
    readonly inserted: number;
    readonly updated: number;
    readonly unchanged: number;
  };
  readonly dishes: {
    readonly total: number;
    readonly inserted: number;
    readonly updated: number;
    readonly unchanged: number;
  };
  readonly cities: number;
  readonly injectionFlagged: readonly string[];
}

export class IngestError extends Error {
  override readonly name = 'IngestError';
}

const INGEST_LOCK_KEY = 7_231_906_412;
const CHUNK = 500;

export async function ingestCatalog(
  db: Database,
  dataset: ParsedDataset,
  datasetSha256: string,
): Promise<IngestSummary> {
  if (!/^[0-9a-f]{64}$/.test(datasetSha256)) throw new IngestError('invalid dataset checksum');

  return db.orm.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${INGEST_LOCK_KEY})`);

    const rCounts = { inserted: 0, updated: 0 };
    for (let i = 0; i < dataset.restaurants.length; i += CHUNK) {
      const rows = dataset.restaurants.slice(i, i + CHUNK).map((r) => ({
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        descriptionRaw: r.descriptionRaw,
        injectionFlag: r.injectionFlag,
        lat: r.location.lat,
        lng: r.location.lng,
        rating: r.rating,
        openHours: r.openHours,
        isOpen: r.isOpen,
        priceBand: r.priceBand,
      }));
      const changed = await tx
        .insert(restaurants)
        .values(rows)
        .onConflictDoUpdate({
          target: restaurants.id,
          set: {
            name: sql`excluded.name`,
            city: sql`excluded.city`,
            cuisine: sql`excluded.cuisine`,
            descriptionRaw: sql`excluded.description_raw`,
            injectionFlag: sql`excluded.injection_flag`,
            lat: sql`excluded.lat`,
            lng: sql`excluded.lng`,
            rating: sql`excluded.rating`,
            openHours: sql`excluded.open_hours`,
            isOpen: sql`excluded.is_open`,
            priceBand: sql`excluded.price_band`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`(restaurants.name, restaurants.city, restaurants.cuisine,
              restaurants.description_raw, restaurants.injection_flag, restaurants.lat,
              restaurants.lng, restaurants.rating, restaurants.open_hours, restaurants.is_open,
              restaurants.price_band)
            is distinct from (excluded.name, excluded.city, excluded.cuisine,
              excluded.description_raw, excluded.injection_flag, excluded.lat, excluded.lng,
              excluded.rating, excluded.open_hours, excluded.is_open, excluded.price_band)`,
        })
        .returning({ inserted: sql<boolean>`(xmax = 0)` });
      for (const c of changed) {
        if (c.inserted) rCounts.inserted++;
        else rCounts.updated++;
      }
    }

    const dCounts = { inserted: 0, updated: 0 };
    for (let i = 0; i < dataset.dishes.length; i += CHUNK) {
      const rows = dataset.dishes.slice(i, i + CHUNK).map((d) => ({
        id: d.id,
        restaurantId: d.restaurantId,
        name: d.name,
        vegType: d.vegType,
        jainFriendly: d.jainFriendly,
        spiceLevel: d.spiceLevel,
        allergens: [...d.allergens],
        pricePaise: d.pricePaise,
        prepMinutes: d.prepMinutes,
        rating: d.rating,
      }));
      const changed = await tx
        .insert(dishes)
        .values(rows)
        .onConflictDoUpdate({
          target: dishes.id,
          set: {
            restaurantId: sql`excluded.restaurant_id`,
            name: sql`excluded.name`,
            vegType: sql`excluded.veg_type`,
            jainFriendly: sql`excluded.jain_friendly`,
            spiceLevel: sql`excluded.spice_level`,
            allergens: sql`excluded.allergens`,
            pricePaise: sql`excluded.price_paise`,
            prepMinutes: sql`excluded.prep_minutes`,
            rating: sql`excluded.rating`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`(dishes.restaurant_id, dishes.name, dishes.veg_type, dishes.jain_friendly,
              dishes.spice_level, dishes.allergens, dishes.price_paise, dishes.prep_minutes,
              dishes.rating)
            is distinct from (excluded.restaurant_id, excluded.name, excluded.veg_type,
              excluded.jain_friendly, excluded.spice_level, excluded.allergens,
              excluded.price_paise, excluded.prep_minutes, excluded.rating)`,
        })
        .returning({ inserted: sql<boolean>`(xmax = 0)` });
      for (const c of changed) {
        if (c.inserted) dCounts.inserted++;
        else dCounts.updated++;
      }
    }

    // Post-condition: the database catalogue is exactly the dataset (no stale extra rows).
    const [rTotal] = await tx.select({ n: count() }).from(restaurants);
    const [dTotal] = await tx.select({ n: count() }).from(dishes);
    if (rTotal?.n !== dataset.restaurants.length || dTotal?.n !== dataset.dishes.length) {
      throw new IngestError(
        `catalogue mismatch after upsert: database has ${rTotal?.n ?? '?'} restaurants / ` +
          `${dTotal?.n ?? '?'} dishes, dataset has ${dataset.restaurants.length} / ` +
          `${dataset.dishes.length}; rows not in the dataset exist (rolled back)`,
      );
    }

    const rUnchanged = dataset.restaurants.length - rCounts.inserted - rCounts.updated;
    const dUnchanged = dataset.dishes.length - dCounts.inserted - dCounts.updated;
    const [imp] = await tx
      .insert(catalogImports)
      .values({
        datasetSha256,
        restaurants: dataset.restaurants.length,
        dishes: dataset.dishes.length,
        inserted: rCounts.inserted + dCounts.inserted,
        updated: rCounts.updated + dCounts.updated,
        unchanged: rUnchanged + dUnchanged,
      })
      .returning({ id: catalogImports.id });
    if (!imp) throw new IngestError('failed to record the import');

    return {
      datasetSha256,
      importId: imp.id,
      restaurants: { total: dataset.restaurants.length, ...rCounts, unchanged: rUnchanged },
      dishes: { total: dataset.dishes.length, ...dCounts, unchanged: dUnchanged },
      cities: new Set(dataset.restaurants.map((r) => r.city)).size,
      injectionFlagged: dataset.validation.injectionFlagged,
    };
  });
}
