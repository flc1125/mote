import { isDocumentId } from '@mote/core';
import { operationIdSchema } from '@mote/protocol';
import type { CatalogDatabase, Layout } from './catalog.js';
import { documentRoot } from './documents.js';

export function documentTableQuery(db: CatalogDatabase) {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_versions'");
}

export function versionDirectory(id: string) {
  if (!isDocumentId(id)) throw new Error('Invalid document');
  return 'managed/document-versions/' + id + '/';
}

export function versionUploadRoot(id: string, ref: string) {
  if (!operationIdSchema.safeParse(ref).success) throw new Error('Invalid document snapshot');
  return versionDirectory(id) + ref;
}

export function snapshotRoot(layout: Layout, id: string, version: number, ref: string | null) {
  if (version === 1 && ref === null) return documentRoot(layout, id);
  if (!Number.isSafeInteger(version) || version < 2 || !ref)
    throw new Error('Invalid document snapshot');
  return versionUploadRoot(id, ref);
}

export interface DocumentPointer {
  id: number;
  document_max?: number | null;
  document_version?: number | null;
}

export async function currentDocumentRoot(
  db: CatalogDatabase,
  layout: Layout,
  id: string,
  row?: DocumentPointer,
) {
  if (row?.document_max == null && row?.document_version == null) return documentRoot(layout, id);
  const version = row?.document_version;
  if (!row || !version || !row.document_max || version > row.document_max)
    throw new Error('Broken document pointer');
  const record = await db
    .prepare(
      `SELECT v.ref FROM document_versions v JOIN publications p ON p.id=v.publication_id
    WHERE p.id=? AND p.kind='document' AND p.public_id=? AND p.document_version=v.version
    AND v.version=? AND v.state='committed'`,
    )
    .bind(row.id, id, version)
    .first<{ ref: string | null }>();
  if (!record) throw new Error('Unavailable document version');
  return snapshotRoot(layout, id, version, record.ref);
}
