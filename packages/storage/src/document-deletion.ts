import { isDocumentId } from '@mote/core';
import { snapshotRoot } from './document-roots.js';
import { DocumentConflict, type DocumentScope } from './document-versions.js';
import { cleanPrefix, type CleanupBucket } from './lifecycle.js';
import type { Layout } from './catalog.js';

// Mark first, then remove only this immutable snapshot. An interrupted pass
// remains visible in history and can be resumed by a freshly authorized owner.
export async function deleteDocumentVersion(
  scope: DocumentScope,
  bucket: CleanupBucket,
  id: string,
  revision: number,
  version: number,
  retry: boolean,
) {
  if (!scope.writable || !isDocumentId(id) || !Number.isSafeInteger(version) || version < 1)
    throw new DocumentConflict();
  const { db, spaceId, actorId } = scope;
  const now = new Date().toISOString();
  if (!retry) {
    const audit = crypto.randomUUID();
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO operations(operation_id,publication_id,actor_kind,actor_id,action,previous_version,result,expected_revision)
      SELECT ?,p.id,'user',?,'delete-document-version',?,'pending',p.revision FROM publications p
      JOIN document_versions v ON p.id=v.publication_id WHERE p.kind='document' AND p.space_id=? AND p.public_id=?
      AND p.revision=? AND p.state IN ('active','disabled') AND p.document_version<>v.version AND v.version=? AND v.state='committed'`,
        )
        .bind(audit, actorId, String(version), spaceId, id, revision, version),
      db
        .prepare(
          `UPDATE document_versions SET state='deleting',deletion_op=?
      WHERE publication_id=(SELECT publication_id FROM operations WHERE operation_id=?) AND version=?`,
        )
        .bind(audit, audit, version),
      db
        .prepare(
          `UPDATE publications SET revision=revision+1,updated_at=? WHERE id=(SELECT publication_id FROM document_versions WHERE deletion_op=?)`,
        )
        .bind(now, audit),
    ]);
    if (results.some((r) => r.meta.changes !== 1)) throw new DocumentConflict();
    revision++;
  }
  const row = await db
    .prepare(
      `SELECT p.layout,v.ref,v.deletion_op audit FROM document_versions v JOIN publications p ON p.id=v.publication_id
   WHERE p.kind='document' AND p.public_id=? AND p.space_id=? AND p.revision=? AND p.document_version<>v.version
   AND p.state IN ('active','disabled') AND v.version=? AND v.state='deleting'`,
    )
    .bind(id, spaceId, revision, version)
    .first<{ layout: Layout; ref: string | null; audit: string }>();
  if (!row || !row.audit) throw new DocumentConflict();
  const root = snapshotRoot(row.layout, id, version, row.ref);
  if ((await cleanPrefix(bucket, root + '/')) !== 'done') return { pending: true, revision };
  await db.batch([
    db
      .prepare(
        `UPDATE document_versions SET state='deleted',title=NULL,filename=NULL,bytes=0,asset_count=0,actor_id=NULL,source='unknown'
    WHERE deletion_op=? AND state='deleting'`,
      )
      .bind(row.audit),
    db
      .prepare(
        "UPDATE operations SET result='committed',finished_at=? WHERE operation_id=? AND result='pending'",
      )
      .bind(new Date().toISOString(), row.audit),
  ]);
  return { pending: false, revision };
}
