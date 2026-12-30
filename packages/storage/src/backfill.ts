import {
  detectImageMimeType,
  extractDocumentTitle,
  isDocumentId,
  sha256Hex,
  validateBundleSize,
} from '@mote/core';
import { isDocumentManifest } from '@mote/protocol';
import { documentTombstone, type CatalogDatabase } from './catalog.js';
import { documentRoot, type DocumentMetadata } from './documents.js';

export interface LegacyBucket {
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  get(key: string): Promise<{
    size: number;
    arrayBuffer(): Promise<ArrayBuffer>;
    text(): Promise<string>;
    body: { cancel(): Promise<void> };
  } | null>;
}

type Issue =
  | 'catalog-conflict'
  | 'deleted'
  | 'invalid-id'
  | 'invalid-manifest'
  | 'id-mismatch'
  | 'invalid-size'
  | 'missing-document'
  | 'invalid-document'
  | 'missing-asset'
  | 'invalid-asset';

interface Page {
  candidates: DocumentMetadata[];
  errors: { id: string; reason: Issue }[];
  cursor?: string;
}

async function verifiedBytes(
  bucket: LegacyBucket,
  key: string,
  expected: { size: number; sha256: string },
) {
  const object = await bucket.get(key);
  if (!object) return null;
  if (object.size !== expected.size) {
    await object.body.cancel();
    return false;
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  return (await sha256Hex(bytes)) === expected.sha256 ? bytes : false;
}

export async function inspectDocument(
  bucket: LegacyBucket,
  id: string,
  root = documentRoot('legacy', id),
  onAssets?: (ids: string[]) => void,
): Promise<DocumentMetadata | Issue> {
  if (!isDocumentId(id)) return 'invalid-id';
  const marker = await bucket.get(root + '/manifest.json');
  if (!marker) return 'invalid-manifest';
  // I/O errors must abort the page so that its cursor is never advanced.
  const json = await marker.text();
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return 'invalid-manifest';
  }
  if (!isDocumentManifest(value)) return 'invalid-manifest';
  if (value.id !== id) return 'id-mismatch';
  const { source, assets, createdAt } = value;
  const sizes = assets.map((asset) => asset.size);
  if (!source.size || !validateBundleSize({ markdownBytes: source.size, assetSizes: sizes }).ok)
    return 'invalid-size';
  if (new Set(assets.map((asset) => asset.id)).size !== assets.length) return 'invalid-manifest';
  const content = await verifiedBytes(bucket, root + '/document.md', source);
  if (content === null) return 'missing-document';
  if (!content) return 'invalid-document';
  let markdown: string;
  try {
    markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(content);
  } catch {
    return 'invalid-document';
  }

  for (const asset of assets) {
    const bytes = await verifiedBytes(bucket, root + '/assets/' + asset.id, asset);
    if (bytes === null) return 'missing-asset';
    if (!bytes || detectImageMimeType(bytes) !== asset.contentType) return 'invalid-asset';
  }
  onAssets?.(assets.map((a) => a.id));
  return {
    id,
    filename: source.name,
    title: extractDocumentTitle(markdown, source.name),
    createdAt,
    bytes: sizes.reduce((sum, size) => sum + size, source.size),
  };
}

export function createBackfill(
  bucket: LegacyBucket,
  db: CatalogDatabase,
  spaceId: string,
  limit = 100,
) {
  if (!spaceId.trim()) throw new Error('Space required');
  async function existingRecord(id: string) {
    const row = await db
      .prepare(
        "SELECT space_id, layout, state FROM publications WHERE kind='document' AND public_id IN (?,?) ORDER BY state='deleted' DESC LIMIT 1",
      )
      .bind(id, await documentTombstone(id))
      .first<{ space_id: string; layout: string; state: string }>();
    if (row === null) return 'missing';
    if (row.state === 'deleted' || row.state === 'deleting') return 'deleted';
    if (
      row.space_id !== spaceId ||
      row.layout !== 'legacy' ||
      !['active', 'disabled'].includes(row.state)
    )
      return 'catalog-conflict';
    return 'matched';
  }
  return {
    async scanLegacyPage(cursor?: string): Promise<Page> {
      const listing = await bucket.list({
        prefix: 'documents/',
        limit,
        ...(cursor ? { cursor } : {}),
      });
      if (listing.truncated && (!listing.cursor || listing.cursor === cursor))
        throw new Error('Invalid continuation');
      const page: Page = {
        candidates: [],
        errors: [],
        cursor: listing.truncated ? listing.cursor : undefined,
      };
      for (const { key } of listing.objects) {
        const match = /^documents\/([^/]+)\/manifest\.json$/.exec(key);
        if (!match) continue;
        const id = match[1]!;
        const existing = await existingRecord(id);
        if (existing === 'deleted' || existing === 'catalog-conflict') {
          page.errors.push({ id, reason: existing });
          continue;
        }
        const result = await inspectDocument(bucket, id);
        if (typeof result === 'string') page.errors.push({ id, reason: result });
        else page.candidates.push(result);
      }
      return page;
    },
    async importLegacyPage(page: Page) {
      let inserted = 0;
      let matched = 0;
      const errors: Page['errors'] = [];
      for (const doc of page.candidates) {
        const result = await db
          .prepare(
            `INSERT INTO publications
          (kind, public_id, space_id, layout, state, title, filename, bytes, created_at, updated_at)
          SELECT 'document', ?, ?, 'legacy', 'active', ?, ?, ?, ?, ?
          WHERE NOT EXISTS(SELECT 1 FROM publications WHERE kind='document' AND public_id=?)
          ON CONFLICT(kind, public_id) DO NOTHING`,
          )
          .bind(
            doc.id,
            spaceId,
            doc.title,
            doc.filename,
            doc.bytes,
            doc.createdAt,
            doc.createdAt,
            await documentTombstone(doc.id),
          )
          .run();
        inserted += result.meta.changes;
        // Recheck conflicts in case a deletion or reservation raced the inventory.
        const existing = await existingRecord(doc.id);
        if (existing === 'matched') matched++;
        else
          errors.push({
            id: doc.id,
            reason: existing === 'deleted' ? 'deleted' : 'catalog-conflict',
          });
      }
      return { inserted, matched, errors };
    },
    async countLegacyDocuments() {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS total FROM publications
        WHERE kind='document' AND space_id=? AND layout='legacy' AND state IN ('active','disabled')`,
        )
        .bind(spaceId)
        .first<{ total: number }>();
      if (!row) throw new Error('Count failed');
      return row.total;
    },
  };
}
