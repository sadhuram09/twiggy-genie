import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

/**
 * Reproducible, hash-verified dataset acquisition.
 * Guarantees: every byte written matches the recorded SHA-256; an existing file whose
 * content differs from the manifest is never overwritten (the run aborts instead).
 */
export interface DatasetManifest {
  name: string;
  source_url: string;
  zip: { path: string; bytes: number; sha256: string };
  extract_dir: string;
  files: Record<string, string>;
}

export class DatasetError extends Error {
  override readonly name = 'DatasetError';
}

export const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Minimal ZIP reader (stored and deflate entries) for a small, hash-verified archive. */
export function readZipEntries(zip: Buffer): Map<string, Buffer> {
  const EOCD = 0x06054b50;
  const CENTRAL = 0x02014b50;
  const LOCAL = 0x04034b50;
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new DatasetError('ZIP end-of-central-directory record not found');

  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(offset) !== CENTRAL)
      throw new DatasetError('Corrupt ZIP central directory');
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLen = zip.readUInt16LE(offset + 28);
    const extraLen = zip.readUInt16LE(offset + 30);
    const commentLen = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue; // directory entry
    if (flags & 0x1) throw new DatasetError(`Encrypted ZIP entry not supported: ${name}`);
    if (zip.readUInt32LE(localOffset) !== LOCAL)
      throw new DatasetError(`Corrupt local header: ${name}`);
    const dataStart =
      localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new DatasetError(`Unsupported ZIP compression method ${method} for ${name}`);
    if (data.length !== size) throw new DatasetError(`Size mismatch for ${name}`);
    entries.set(name, data);
  }
  return entries;
}

/** Path-traversal guard: entry names must resolve inside the extraction directory. */
export function safeJoin(baseDir: string, entryName: string): string {
  const target = path.resolve(baseDir, entryName);
  const base = path.resolve(baseDir);
  if (!target.startsWith(base + path.sep)) {
    throw new DatasetError(`Refusing ZIP entry outside extraction directory: ${entryName}`);
  }
  return target;
}

async function writeAtomic(file: string, data: Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, data, { flag: 'wx', mode: 0o644 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

export type FileStatus = 'verified' | 'written' | 'missing';

export interface SyncReport {
  zip: FileStatus | 'downloaded';
  files: Record<string, FileStatus>;
}

export interface SyncOptions {
  rootDir: string;
  manifest: DatasetManifest;
  verifyOnly?: boolean;
  fetchZip?: (url: string) => Promise<Buffer>;
  log?: (line: string) => void;
}

async function defaultFetchZip(url: string): Promise<Buffer> {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new DatasetError(`Download failed: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Compares an existing file with its expected hash; throws if it was modified. */
async function checkExisting(file: string, expected: string, label: string): Promise<boolean> {
  if (!existsSync(file)) return false;
  const actual = sha256(await readFile(file));
  if (actual !== expected) {
    throw new DatasetError(
      `${label} exists but its SHA-256 (${actual}) differs from the manifest (${expected}). ` +
        'Refusing to overwrite. Move or delete the file yourself if you intend to replace it.',
    );
  }
  return true;
}

export async function syncDataset(options: SyncOptions): Promise<SyncReport> {
  const { rootDir, manifest, verifyOnly = false, log = () => undefined } = options;
  const fetchZip = options.fetchZip ?? defaultFetchZip;
  const zipPath = path.resolve(rootDir, manifest.zip.path);
  const extractDir = path.resolve(rootDir, manifest.extract_dir);
  const report: SyncReport = { zip: 'missing', files: {} };

  // 1. Every already-present file must match its recorded hash.
  const zipPresent = await checkExisting(zipPath, manifest.zip.sha256, manifest.zip.path);
  if (zipPresent) report.zip = 'verified';
  const missing: string[] = [];
  for (const [entry, expected] of Object.entries(manifest.files)) {
    const target = safeJoin(extractDir, entry);
    const label = path.relative(rootDir, target);
    if (await checkExisting(target, expected, label)) report.files[entry] = 'verified';
    else {
      report.files[entry] = 'missing';
      missing.push(entry);
    }
  }

  if (verifyOnly) {
    const problems = [...(zipPresent ? [] : [manifest.zip.path]), ...missing];
    if (problems.length > 0)
      throw new DatasetError(`Missing dataset files: ${problems.join(', ')}`);
    log('All dataset files present and verified.');
    return report;
  }
  if (zipPresent && missing.length === 0) {
    log('All dataset files already present and verified; nothing to do.');
    return report;
  }

  // 2. Obtain the archive (local verified copy, or download + verify before writing).
  let zip: Buffer;
  if (zipPresent) {
    zip = await readFile(zipPath);
  } else {
    log(`Downloading ${manifest.source_url}`);
    zip = await fetchZip(manifest.source_url);
    const actual = sha256(zip);
    if (actual !== manifest.zip.sha256) {
      throw new DatasetError(
        `Downloaded archive SHA-256 ${actual} does not match manifest ${manifest.zip.sha256}; nothing written.`,
      );
    }
    await writeAtomic(zipPath, zip);
    report.zip = 'downloaded';
  }

  // 3. Extract only missing files, each verified before it is written.
  const entries = readZipEntries(zip);
  for (const entry of missing) {
    const data = entries.get(entry);
    if (!data) throw new DatasetError(`Archive does not contain expected entry ${entry}`);
    const actual = sha256(data);
    if (actual !== manifest.files[entry]) {
      throw new DatasetError(`Entry ${entry} hash ${actual} does not match manifest`);
    }
    await writeAtomic(safeJoin(extractDir, entry), data);
    report.files[entry] = 'written';
  }
  log(`Dataset ready in ${path.relative(rootDir, extractDir) || '.'}`);
  return report;
}
