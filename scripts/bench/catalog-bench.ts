/**
 * pnpm bench — small, reproducible micro-benchmark of the in-memory catalogue and search.
 * Measures: dataset validation + catalogue build time, heap growth, and search latency
 * (single and combined filters) over the official dataset. Optional: DATABASE_URL to also time
 * loading the catalogue from PostgreSQL. Numbers are for this machine only.
 */
import os from 'node:os';
import { performance } from 'node:perf_hooks';

import { loadCatalogFromDatabase } from '../../src/server/catalog/service.js';
import { createDatabase } from '../../src/server/db/client.js';
import { normalizeAllergens } from '../../src/server/domain/allergens.js';
import { buildCatalog } from '../../src/server/domain/catalog.js';
import type { SearchInput } from '../../src/server/domain/search.js';
import { searchCatalog } from '../../src/server/domain/search.js';
import type { City, Diet } from '../../src/server/domain/types.js';
import { CITIES } from '../../src/server/domain/types.js';
import { loadOfficialDataset } from '../dataset/official.js';

const ITERATIONS = Number(process.env['BENCH_ITERATIONS'] ?? 2000);
const gc = (globalThis as { gc?: () => void }).gc;

function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return {
    n: s.length,
    p50_ms: +at(0.5).toFixed(3),
    p95_ms: +at(0.95).toFixed(3),
    max_ms: +s[s.length - 1]!.toFixed(3),
  };
}

gc?.();
const heapBefore = process.memoryUsage().heapUsed;
let t = performance.now();
const { parsed, datasetSha256 } = await loadOfficialDataset();
const validateMs = performance.now() - t;
t = performance.now();
const catalog = buildCatalog(parsed.restaurants, parsed.dishes, datasetSha256);
const buildMs = performance.now() - t;
gc?.();
const heapAfter = process.memoryUsage().heapUsed;

const scenarios: Record<string, SearchInput> = {
  no_filters: {},
  query_only: { query: 'paneer biryani' },
  combined: {
    query: 'dosa',
    max_price_inr: 300,
    min_rating: 4,
    max_eta_minutes: 45,
    spice_max: 3,
    sort: 'eta',
    limit: 10,
    dishes_per_restaurant: 5,
  },
  impossible: { cuisine: 'Desserts', max_price_inr: 50 },
};
const profiles: { diet: Diet; city: City; allergens: string[] }[] = CITIES.map((city, i) => ({
  city,
  diet: (['veg', 'jain', 'eggetarian', 'nonveg'] as const)[i % 4]!,
  allergens: i % 2 ? ['peanut', 'fish'] : ['dairy'],
}));

const latency: Record<string, ReturnType<typeof stats>> = {};
for (const [name, input] of Object.entries(scenarios)) {
  const samples: number[] = [];
  for (let i = 0; i < ITERATIONS; i++) {
    const p = profiles[i % profiles.length]!;
    const profile = {
      diet: p.diet,
      city: p.city,
      allergens: normalizeAllergens(p.allergens),
      defaultBudgetPaise: null,
    };
    const start = performance.now();
    searchCatalog({ catalog, profile, origin: null }, input);
    samples.push(performance.now() - start);
  }
  latency[name] = stats(samples.slice(Math.floor(ITERATIONS / 10))); // drop warm-up tenth
}

let dbLoadMs: number | null = null;
const url = process.env['DATABASE_URL'];
if (url) {
  const db = createDatabase(url, { max: 2 });
  try {
    t = performance.now();
    await loadCatalogFromDatabase(db);
    dbLoadMs = +(performance.now() - t).toFixed(1);
  } finally {
    await db.close();
  }
}

console.log(
  JSON.stringify(
    {
      conditions: {
        node: process.version,
        platform: `${os.platform()} ${os.release()}`,
        cpu: os.cpus()[0]?.model ?? 'unknown',
        cpus: os.cpus().length,
        iterations_per_scenario: ITERATIONS,
        gc_exposed: Boolean(gc),
      },
      dataset: { restaurants: catalog.restaurants.size, dishes: catalog.dishes.size },
      load: {
        verify_and_validate_ms: +validateMs.toFixed(1),
        build_catalog_ms: +buildMs.toFixed(1),
        load_from_postgres_ms: dbLoadMs,
        heap_delta_mb: +((heapAfter - heapBefore) / 1024 / 1024).toFixed(1),
      },
      search_latency: latency,
    },
    null,
    2,
  ),
);
