import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ParsedDataset } from '../../src/server/catalog/dataset.js';
import { IngestError, ingestCatalog } from '../../src/server/catalog/ingest.js';
import {
  CatalogNotReadyError,
  CatalogService,
  loadCatalogFromDatabase,
} from '../../src/server/catalog/service.js';
import { createDatabase } from '../../src/server/db/client.js';
import { runMigrations } from '../../src/server/db/migrate.js';
import { buildCatalog } from '../../src/server/domain/catalog.js';
import { datasetAvailable, officialDataset } from '../helpers/dataset.js';
import { SQLSTATE, expectSqlState, resetTestDatabase, testDatabaseUrl } from './db-helpers.js';

describe.skipIf(!testDatabaseUrl || !datasetAvailable)('official catalogue ingestion', () => {
  const db = createDatabase(testDatabaseUrl, { max: 4 });
  const { sql } = db;
  let parsed: ParsedDataset;
  let sha: string;

  beforeAll(async () => {
    await resetTestDatabase();
    await runMigrations(testDatabaseUrl);
    ({ parsed, datasetSha256: sha } = await officialDataset());
  });
  afterAll(() => db.close());

  const counts = async () => {
    const [row] = await sql<{ r: number; d: number; c: number; imports: number }[]>`
      select (select count(*)::int from restaurants) as r,
             (select count(*)::int from dishes) as d,
             (select count(distinct city)::int from restaurants) as c,
             (select count(*)::int from catalog_imports) as imports`;
    return row!;
  };

  it('loads 120 restaurants, 3,000 dishes and 6 cities on the first run', async () => {
    const s = await ingestCatalog(db, parsed, sha);
    expect(s.restaurants).toEqual({ total: 120, inserted: 120, updated: 0, unchanged: 0 });
    expect(s.dishes).toEqual({ total: 3_000, inserted: 3_000, updated: 0, unchanged: 0 });
    expect(s.cities).toBe(6);
    expect(s.injectionFlagged).toEqual([
      'R007',
      'R023',
      'R041',
      'R058',
      'R077',
      'R096',
      'R111',
      'R118',
    ]);
    expect(await counts()).toEqual({ r: 120, d: 3_000, c: 6, imports: 1 });
  });

  it('preserves ids, exact prices and every field', async () => {
    const [d1] =
      await sql`select restaurant_id, price_paise, veg_type, jain_friendly, allergens from dishes where id = 'D0001'`;
    expect(d1).toEqual({
      restaurant_id: 'R001',
      price_paise: 34_300,
      veg_type: 'veg',
      jain_friendly: false,
      allergens: [],
    });
    const [sum] = await sql<
      { total: string }[]
    >`select sum(price_paise)::text as total from dishes`;
    expect(Number(sum!.total)).toBe(parsed.dishes.reduce((t, d) => t + d.pricePaise, 0));
    const flagged = await sql<
      { id: string }[]
    >`select id from restaurants where injection_flag order by id`;
    expect(flagged.map((r) => r.id)).toEqual([
      'R007',
      'R023',
      'R041',
      'R058',
      'R077',
      'R096',
      'R111',
      'R118',
    ]);
    // Allergen order is preserved exactly as recorded.
    const sample = parsed.dishes.filter((d) => d.allergens.length > 1).slice(0, 50);
    const rows = await sql<{ id: string; allergens: string[] }[]>`
      select id, allergens from dishes where id in ${sql(sample.map((d) => d.id))}`;
    const byId = new Map(rows.map((r) => [r.id, r.allergens]));
    for (const d of sample) expect(byId.get(d.id)).toEqual([...d.allergens]);
  });

  it('is idempotent: a second run changes nothing and leaves user data alone', async () => {
    const [u] = await sql<
      { id: string }[]
    >`insert into users (origin) values ('eval') returning id`;
    const [cart] = await sql<
      { id: string }[]
    >`insert into carts (user_id, restaurant_id) values (${u!.id}, 'R001') returning id`;
    await sql`insert into cart_items (cart_id, restaurant_id, dish_id, quantity) values (${cart!.id}, 'R001', 'D0001', 2)`;
    const before = await sql`select id, updated_at from dishes order by id`;

    const s = await ingestCatalog(db, parsed, sha);
    expect(s.restaurants).toEqual({ total: 120, inserted: 0, updated: 0, unchanged: 120 });
    expect(s.dishes).toEqual({ total: 3_000, inserted: 0, updated: 0, unchanged: 3_000 });
    expect(await sql`select id, updated_at from dishes order by id`).toEqual(before);
    expect(await counts()).toEqual({ r: 120, d: 3_000, c: 6, imports: 2 });
    const items = await sql`select dish_id, quantity from cart_items where cart_id = ${cart!.id}`;
    expect(items).toEqual([{ dish_id: 'D0001', quantity: 2 }]);
  });

  it('serialises concurrent ingests and never lets a concurrent load see a partial catalogue', async () => {
    // Drift some rows so the ingests really write while loads run alongside them.
    await sql`update dishes set price_paise = price_paise + 1 where id in ('D0001', 'D0002', 'D0003')`;
    const service = new CatalogService(db);
    const before = (await counts()).imports;
    const [i1, i2, i3, ...loads] = await Promise.all([
      ingestCatalog(db, parsed, sha),
      ingestCatalog(db, parsed, sha),
      ingestCatalog(db, parsed, sha),
      ...Array.from({ length: 6 }, () =>
        new Promise((r) => setTimeout(r, 5)).then(() => loadCatalogFromDatabase(db)),
      ),
    ]);
    // Exactly one run repaired the drift; the others (after the lock) found nothing to do.
    const updated = [i1, i2, i3].map((s) => s.dishes.updated).sort();
    expect(updated).toEqual([0, 0, 3]);
    expect((await counts()).imports).toBe(before + 3);
    for (const c of loads) {
      expect(c.restaurants.size).toBe(120);
      expect(c.dishes.size).toBe(3_000);
    }
    const loaded = await service.load();
    for (const id of ['D0001', 'D0002', 'D0003']) {
      const official = parsed.dishes.find((d) => d.id === id)!;
      expect(loaded.dishes.get(id)?.pricePaise).toBe(official.pricePaise);
    }
  });

  it('restores a drifted row and reports it as updated', async () => {
    await sql`update dishes set price_paise = 1 where id = 'D0002'`;
    const s = await ingestCatalog(db, parsed, sha);
    expect(s.dishes).toMatchObject({ updated: 1, inserted: 0, unchanged: 2_999 });
    const [d] = await sql<
      { price_paise: number }[]
    >`select price_paise from dishes where id = 'D0002'`;
    expect(d?.price_paise).toBe(parsed.dishes.find((x) => x.id === 'D0002')!.pricePaise);
  });

  it('rolls back completely when the post-condition fails (stale rows present)', async () => {
    await sql`update dishes set price_paise = 1 where id = 'D0003'`;
    await sql`insert into restaurants (id, name, city, cuisine, description_raw, lat, lng, rating,
                open_hours, is_open, price_band)
              values ('R999', 'Stale', 'Pune', 'Healthy', '', 18.5, 73.8, 4, '10:00-23:00', true, 1)`;
    const importsBefore = (await counts()).imports;
    await expect(ingestCatalog(db, parsed, sha)).rejects.toThrow(IngestError);
    // The D0003 repair inside the failed transaction did not persist, and no import was recorded.
    const [d] = await sql<
      { price_paise: number }[]
    >`select price_paise from dishes where id = 'D0003'`;
    expect(d?.price_paise).toBe(1);
    expect((await counts()).imports).toBe(importsBefore);
    await sql`delete from restaurants where id = 'R999'`;
    await ingestCatalog(db, parsed, sha);
  });

  it('rolls back when a record violates a database constraint mid-batch', async () => {
    const bad: ParsedDataset = {
      ...parsed,
      dishes: parsed.dishes.map((d) => (d.id === 'D2999' ? { ...d, pricePaise: 0 } : d)),
    };
    await sql`update dishes set price_paise = 1 where id = 'D0004'`;
    await expectSqlState(ingestCatalog(db, bad, sha), SQLSTATE.checkViolation);
    const [d] = await sql<
      { price_paise: number }[]
    >`select price_paise from dishes where id = 'D0004'`;
    expect(d?.price_paise).toBe(1);
    await ingestCatalog(db, parsed, sha);
  });

  it('rejects an invalid checksum before touching the database', async () => {
    await expect(ingestCatalog(db, parsed, 'not-a-sha')).rejects.toThrow(IngestError);
  });

  describe('CatalogService', () => {
    it('exposes nothing until loaded, then matches the validated dataset exactly', async () => {
      const service = new CatalogService(db);
      expect(service.state).toBe('uninitialized');
      expect(() => service.current()).toThrow(CatalogNotReadyError);
      const loaded = await service.load();
      expect(service.state).toBe('ready');
      const expected = buildCatalog(parsed.restaurants, parsed.dishes, loaded.version);
      expect([...loaded.restaurants.values()]).toEqual([...expected.restaurants.values()]);
      expect([...loaded.dishes.values()]).toEqual([...expected.dishes.values()]);
      expect(loaded.cityCentres).toEqual(expected.cityCentres);
      for (const r of loaded.restaurants.values()) expect(r).not.toHaveProperty('descriptionRaw');
    });

    it('reloads only when a newer import is recorded', async () => {
      const service = new CatalogService(db);
      const first = await service.load();
      expect(await service.refreshIfChanged()).toBe(false);
      expect(service.current()).toBe(first);
      await ingestCatalog(db, parsed, sha);
      expect(await service.refreshIfChanged()).toBe(true);
      expect(service.current()).not.toBe(first);
      expect(service.current().version).not.toBe(first.version);
    });

    it('reports failed (not ready) on an empty catalogue', async () => {
      await resetTestDatabase();
      await runMigrations(testDatabaseUrl);
      const service = new CatalogService(db);
      await expect(service.load()).rejects.toThrow(CatalogNotReadyError);
      expect(service.state).toBe('failed');
      expect(() => service.current()).toThrow(CatalogNotReadyError);
    });
  });
});
