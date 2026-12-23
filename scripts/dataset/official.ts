import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { ParsedDataset } from '../../src/server/catalog/dataset.js';
import { OFFICIAL_EXPECTATIONS, parseDataset } from '../../src/server/catalog/dataset.js';
import type { DatasetManifest } from './dataset.js';
import { DatasetError, sha256 } from './dataset.js';

/**
 * Loads the official dataset from the git-ignored extract directory, after verifying each
 * JSON file against the committed manifest digest. Read-only: never modifies dataset files.
 */
export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const RESTAURANTS = 'twiggy_genie_v1/restaurants.json';
const DISHES = 'twiggy_genie_v1/dishes.json';

export interface OfficialDataset {
  readonly parsed: ParsedDataset;
  /** SHA-256 of the official ZIP (the manifest), recorded with every import. */
  readonly datasetSha256: string;
  readonly fileDigests: Readonly<Record<string, string>>;
}

export async function readManifest(rootDir = REPO_ROOT): Promise<DatasetManifest> {
  const raw = await readFile(path.join(rootDir, 'scripts/dataset/manifest.json'), 'utf8');
  return JSON.parse(raw) as DatasetManifest;
}

export function officialDatasetPresent(rootDir = REPO_ROOT): boolean {
  return [RESTAURANTS, DISHES].every((f) => existsSync(path.join(rootDir, 'data/raw', f)));
}

export async function loadOfficialDataset(rootDir = REPO_ROOT): Promise<OfficialDataset> {
  const manifest = await readManifest(rootDir);
  const extractDir = path.join(rootDir, manifest.extract_dir);
  const digests: Record<string, string> = {};
  const contents: Record<string, Buffer> = {};
  for (const name of [RESTAURANTS, DISHES]) {
    const file = path.join(extractDir, name);
    if (!existsSync(file)) {
      throw new DatasetError(`${name} is missing; run \`pnpm dataset:fetch\` first`);
    }
    const bytes = await readFile(file);
    const actual = sha256(bytes);
    const expected = manifest.files[name];
    if (actual !== expected) {
      throw new DatasetError(
        `${name} checksum mismatch (expected ${expected ?? 'unknown'}, got ${actual}); ` +
          'refusing to ingest a modified dataset',
      );
    }
    digests[name] = actual;
    contents[name] = bytes;
  }
  const parse = (name: string): unknown =>
    JSON.parse((contents[name] ?? Buffer.alloc(0)).toString('utf8'));
  return {
    parsed: parseDataset(parse(RESTAURANTS), parse(DISHES), OFFICIAL_EXPECTATIONS),
    datasetSha256: manifest.zip.sha256,
    fileDigests: digests,
  };
}
