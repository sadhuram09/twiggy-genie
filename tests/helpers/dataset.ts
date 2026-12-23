import { loadOfficialDataset, officialDatasetPresent } from '../../scripts/dataset/official.js';
import type { OfficialDataset } from '../../scripts/dataset/official.js';
import type { Catalog } from '../../src/server/domain/catalog.js';
import { buildCatalog } from '../../src/server/domain/catalog.js';

/**
 * Real-dataset tests read the git-ignored, checksum-verified files at runtime; no dataset text
 * is committed. Locally they skip when the dataset is absent; in CI (CI=true) a missing dataset
 * is a hard failure so these tests can never be silently skipped there.
 */
export const datasetAvailable = officialDatasetPresent();
if (!datasetAvailable && process.env['CI'] === 'true') {
  throw new Error('official dataset missing in CI: run `pnpm dataset:fetch` before tests');
}

let cached: Promise<OfficialDataset> | null = null;
export function officialDataset(): Promise<OfficialDataset> {
  cached ??= loadOfficialDataset();
  return cached;
}

export async function officialCatalog(): Promise<Catalog> {
  const { parsed, datasetSha256 } = await officialDataset();
  return buildCatalog(parsed.restaurants, parsed.dishes, datasetSha256);
}
