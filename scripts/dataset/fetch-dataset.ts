import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DatasetError, type DatasetManifest, syncDataset } from './dataset.js';

/**
 * Usage:
 *   pnpm dataset:fetch    download (if needed), verify and extract the official dataset
 *   pnpm dataset:verify   verify local files only; no network, exit 1 if missing or modified
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(here, '..', '..');

async function run(): Promise<void> {
  const manifest = JSON.parse(
    await readFile(path.join(here, 'manifest.json'), 'utf8'),
  ) as DatasetManifest;
  const verifyOnly = process.argv.includes('--verify-only');
  const report = await syncDataset({ rootDir, manifest, verifyOnly, log: console.log });
  console.log(JSON.stringify(report, null, 2));
}

run().catch((error: unknown) => {
  if (error instanceof DatasetError) {
    console.error(`dataset: ${error.message}`);
    process.exit(1);
  }
  throw error;
});
