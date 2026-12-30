import { expect, it } from 'vitest';
import { isSiteManifest, isSiteUpload } from './site.js';
const entry = { path: 'index.html', field: 'file_0' };
const asset = { path: 'app.js', field: 'file_1' };
const base = { version: 1, entry: 'index.html', files: [entry, asset] };
it('requires one safe root entry and one unique field per path', () => {
  expect(isSiteUpload(base)).toBe(true);
  for (const files of [
    [],
    [asset],
    [entry, entry],
    [entry, { ...asset, path: entry.path }],
    [entry, { ...asset, field: entry.field }],
    [entry, { ...asset, path: '../app.js' }],
    [{ ...entry, field: 'manifest' }],
  ]) {
    expect(isSiteUpload({ ...base, files })).toBe(false);
  }
  expect(isSiteUpload({ ...base, entry: 'app.js' })).toBe(false);
  expect(isSiteUpload({ ...base, siteId: 'not-a-create' })).toBe(false);
  expect(
    isSiteUpload({
      ...base,
      files: Array.from({ length: 201 }, (_, i) =>
        i ? { field: 'file_' + i, path: i + '.js' } : entry,
      ),
    }),
  ).toBe(false);
});
it('validates server manifest identities, paths, types, sizes and digests', () => {
  const file = { path: 'index.html', size: 123, sha256: 'a'.repeat(64), contentType: 'text/html' };
  const stored = {
    version: 1,
    siteId: 'c'.repeat(20),
    deploymentId: 'd'.repeat(20),
    entry: 'index.html',
    files: [file],
  };
  expect(isSiteManifest(stored)).toBe(true);
  for (const diff of [
    { size: 0 },
    { size: -1 },
    { size: 10485761 },
    { contentType: 'text/plain' },
    { sha256: 'bad' },
    { path: 'secret.js' },
  ]) {
    expect(isSiteManifest({ ...stored, files: [{ ...file, ...diff }] })).toBe(false);
  }
  expect(isSiteManifest({ ...stored, deploymentId: '../other' })).toBe(false);
});
