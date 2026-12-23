import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  DatasetError,
  type DatasetManifest,
  readZipEntries,
  safeJoin,
  sha256,
  syncDataset,
} from '../../scripts/dataset/dataset.js';

/** Builds a small ZIP (one stored entry, one deflated entry) for tests. */
function buildZip(files: Record<string, { data: Buffer; deflate: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, { data, deflate }] of Object.entries(files)) {
    const body = deflate ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const a = Buffer.from('{"hello":"world"}');
const b = Buffer.from('id,name\nR001,Example\n'.repeat(50));
const zip = buildZip({
  'pkg/a.json': { data: a, deflate: false },
  'pkg/b.csv': { data: b, deflate: true },
});
const manifest: DatasetManifest = {
  name: 'test',
  source_url: 'https://example.invalid/test.zip',
  zip: { path: 'data/test.zip', bytes: zip.length, sha256: sha256(zip) },
  extract_dir: 'data/raw',
  files: { 'pkg/a.json': sha256(a), 'pkg/b.csv': sha256(b) },
};
const tempRoot = () => mkdtempSync(path.join(tmpdir(), 'tg-dataset-'));
const fetchOk = () => Promise.resolve(zip);

describe('readZipEntries', () => {
  it('extracts stored and deflated entries byte-exactly', () => {
    const entries = readZipEntries(zip);
    expect(entries.get('pkg/a.json')?.equals(a)).toBe(true);
    expect(entries.get('pkg/b.csv')?.equals(b)).toBe(true);
  });
});

describe('safeJoin', () => {
  it('rejects path traversal', () => {
    expect(() => safeJoin('/tmp/base', '../evil.txt')).toThrow(DatasetError);
    expect(safeJoin('/tmp/base', 'pkg/a.json')).toBe(path.resolve('/tmp/base/pkg/a.json'));
  });
});

describe('syncDataset', () => {
  it('downloads, verifies and extracts into an empty directory, then is idempotent', async () => {
    const root = tempRoot();
    const first = await syncDataset({ rootDir: root, manifest, fetchZip: fetchOk });
    expect(first.zip).toBe('downloaded');
    expect(first.files).toEqual({ 'pkg/a.json': 'written', 'pkg/b.csv': 'written' });
    expect(readFileSync(path.join(root, 'data/raw/pkg/a.json')).equals(a)).toBe(true);

    const second = await syncDataset({
      rootDir: root,
      manifest,
      fetchZip: () => Promise.reject(new Error('should not download again')),
    });
    expect(second.zip).toBe('verified');
    expect(second.files).toEqual({ 'pkg/a.json': 'verified', 'pkg/b.csv': 'verified' });
  });

  it('refuses a download whose hash differs and writes nothing', async () => {
    const root = tempRoot();
    await expect(
      syncDataset({ rootDir: root, manifest, fetchZip: () => Promise.resolve(Buffer.from('x')) }),
    ).rejects.toThrow(/does not match manifest/);
    await expect(syncDataset({ rootDir: root, manifest, verifyOnly: true })).rejects.toThrow(
      /Missing dataset files/,
    );
  });

  it('never overwrites a locally modified file', async () => {
    const root = tempRoot();
    await syncDataset({ rootDir: root, manifest, fetchZip: fetchOk });
    const target = path.join(root, 'data/raw/pkg/a.json');
    writeFileSync(target, '{"tampered":true}');
    await expect(syncDataset({ rootDir: root, manifest, fetchZip: fetchOk })).rejects.toThrow(
      /Refusing to overwrite/,
    );
    expect(readFileSync(target, 'utf8')).toBe('{"tampered":true}');
  });

  it('restores only missing files from a verified local archive', async () => {
    const root = tempRoot();
    await mkdir(path.join(root, 'data'), { recursive: true });
    writeFileSync(path.join(root, 'data/test.zip'), zip);
    const report = await syncDataset({
      rootDir: root,
      manifest,
      fetchZip: () => Promise.reject(new Error('no network expected')),
    });
    expect(report.zip).toBe('verified');
    expect(report.files['pkg/b.csv']).toBe('written');
  });
});
