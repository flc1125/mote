import { isSiteId, sha256Hex, SITE_ENTRY } from '@mote/core';
import { isSiteManifest, type SiteManifest } from '@mote/protocol';
import { checkOperationWrite, type OperationLease } from './recovery.js';

interface SnapshotId {
  siteId: string;
  deploymentId: string;
}

export interface SnapshotReader {
  get(key: string): Promise<{
    size: number;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
    body: { cancel(): Promise<void> };
  } | null>;
}

export interface SiteBucket {
  put(
    key: string,
    value: Uint8Array | string,
    options: { onlyIf: { etagDoesNotMatch: string } },
  ): Promise<unknown>;
}
export type PreparedSiteFile = SiteManifest['files'][number] & { bytes: Uint8Array };

export function deploymentRoot(siteId: string, deploymentId: string) {
  if (!isSiteId(siteId) || !isSiteId(deploymentId)) throw new Error('Invalid deployment');
  return 'sites/' + siteId + '/deployments/' + deploymentId + '/';
}

export async function writeSnapshot(
  bucket: SiteBucket,
  job: SnapshotId,
  files: PreparedSiteFile[],
  written?: string[],
  operation?: Pick<OperationLease, 'until'>,
) {
  const { siteId, deploymentId } = job;
  const prefix = deploymentRoot(siteId, deploymentId);
  const write = async (key: string, data: string | Uint8Array) => {
    checkOperationWrite(operation);
    const saved = await bucket.put(prefix + key, data, { onlyIf: { etagDoesNotMatch: '*' } });
    if (saved === null) throw new Error('Snapshot already exists');
    written?.push(prefix + key);
  };
  const manifest: SiteManifest = { version: 1, entry: SITE_ENTRY, siteId, deploymentId, files: [] };
  for (const { bytes, ...file } of files) {
    await write('files/' + file.path, bytes);
    manifest.files.push(file);
  }
  await write('manifest.json', JSON.stringify(manifest));
}

export async function readSnapshotManifest(bucket: SnapshotReader, snapshot: SnapshotId) {
  const { siteId, deploymentId } = snapshot;
  const marker = await bucket.get(deploymentRoot(siteId, deploymentId) + 'manifest.json');
  if (!marker) return null;
  if (marker.size > 2 * 1024 * 1024) {
    await marker.body.cancel();
    return null;
  }
  const raw = await marker.text();
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isSiteManifest(manifest) ||
    manifest.siteId !== siteId ||
    manifest.deploymentId !== deploymentId
  )
    return null;
  return manifest;
}

// Rollback is rare. Check every file before switching the live pointer, even
// when a damaged object has exactly the original length. Keep one file in memory.
export async function verifySnapshot(
  bucket: SnapshotReader,
  snapshot: SnapshotId,
  expected: { fileCount: number; bytes: number; manifestKey: string },
) {
  const prefix = deploymentRoot(snapshot.siteId, snapshot.deploymentId);
  if (expected.manifestKey !== prefix + 'manifest.json') return false;
  const manifest = await readSnapshotManifest(bucket, snapshot);
  if (
    !manifest ||
    manifest.files.length !== expected.fileCount ||
    manifest.files.reduce((total, file) => total + file.size, 0) !== expected.bytes
  )
    return false;
  for (const file of manifest.files) {
    const object = await bucket.get(prefix + 'files/' + file.path);
    if (!object) return false;
    if (object.size !== file.size) {
      await object.body.cancel();
      return false;
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    if ((await sha256Hex(bytes)) !== file.sha256) return false;
  }
  return true;
}
