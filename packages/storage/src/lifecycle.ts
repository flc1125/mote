import { hasShareLinks, invalidateShare } from './share-policy.js';
import { isDocumentId } from '@mote/core';
import type { LegacyBucket } from './backfill.js';
import { documentTombstone, type CatalogDatabase, type Layout } from './catalog.js';
import { documentRoot } from './documents.js';
import { documentTableQuery, versionDirectory } from './document-roots.js';
import { mutatePublication, type Target } from './management.js';

export interface CleanupBucket extends Pick<LegacyBucket, 'list'> {
  delete(keys: string[]): Promise<void>;
}

export async function cleanPrefix(bucket: CleanupBucket, prefix: string) {
  return (await cleanPrefixPage(bucket, prefix)).status;
}

export async function cleanPrefixPage(bucket: CleanupBucket, prefix: string) {
  let status: 'pending' | 'failed' | 'done' = 'pending';
  let removed = false;
  try {
    // Always list from the start. A cursor can skip files after a partial deletion.
    const { objects } = await bucket.list({ prefix, limit: 100 });
    const keys = objects.map((obj) => obj.key);
    if (keys.some((key) => !key.startsWith(prefix))) throw new Error('Unexpected object');
    if (keys.length) {
      await bucket.delete(keys);
      removed = true;
    }
    const remaining = await bucket.list({ prefix, limit: 1 });
    if (!remaining.objects.length && !remaining.truncated) status = 'done';
  } catch {
    status = 'failed';
  }
  return { status, removed };
}

export async function changeAccess(
  db: CatalogDatabase,
  target: Target,
  action: 'disable' | 'restore' | 'delete',
): Promise<{ revision: number; jobId?: number } | null> {
  const transitions = {
    disable: { from: ['active'], to: 'disabled' },
    restore: { from: ['disabled'], to: 'active' },
    delete: { from: ['active', 'disabled'], to: 'deleting' },
  };
  const { from, to } = transitions[action];
  const migrated =
    action !== 'restore' &&
    (await db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reader_sessions'")
      .first());
  const remove = action === 'delete';
  const shares = migrated && (await hasShareLinks(db));
  const result = await mutatePublication(
    db,
    target,
    action,
    from,
    'state=?' +
      (migrated
        ? ',access_revision=access_revision+1' +
          (remove ? ",access_mode='link',expires_at=NULL" : '')
        : ''),
    [to],
    undefined,
    migrated
      ? (op) =>
          ['reader_sessions', 'reader_challenges', ...(remove ? ['publication_passwords'] : [])]
            .map((table) =>
              db
                .prepare(
                  'DELETE FROM ' +
                    table +
                    ' WHERE publication_id=(SELECT publication_id FROM operations WHERE operation_id=?)',
                )
                .bind(op),
            )
            .concat(shares ? invalidateShare(db, op, action) : [])
      : undefined,
  );
  if (!result) return null;
  return { revision: result.revision, ...(result.jobId ? { jobId: result.jobId } : {}) };
}

export async function resumeCleanup(
  db: CatalogDatabase,
  bucket: CleanupBucket,
  jobId: number,
  target: Target,
) {
  const { id, revision, spaceId } = target;
  if (!isDocumentId(id)) return null;
  const tombstone = await documentTombstone(id);
  const job = await db
    .prepare(
      `SELECT p.layout,j.state,j.attempts,j.operation_id AS operationId
    FROM cleanup_jobs j JOIN operations o ON j.operation_id=o.operation_id
    JOIN publications p ON o.publication_id=p.id
    WHERE j.id=? AND p.kind='document' AND p.space_id=? AND o.action='delete' AND (
      (p.public_id=? AND p.revision=? AND p.state='deleting' AND o.result='pending' AND j.state<>'done') OR
      (p.public_id=? AND p.revision=? AND p.state='deleted' AND o.result='committed' AND j.state='done'))`,
    )
    .bind(jobId, spaceId, id, revision, tombstone, revision + 1)
    .first<{ layout: Layout; state: string; attempts: number; operationId: string }>();
  if (!job) return null;
  if (job.state === 'done') return { pending: false };
  if (job.layout !== 'legacy' && job.layout !== 'managed') throw new Error('Unknown layout');

  // An interrupted attempt can be superseded. Only the latest attempt may
  // record progress. All R2 deletions are idempotent within this frozen prefix.
  const attempt = job.attempts + 1;
  const claimed = await db
    .prepare(
      `UPDATE cleanup_jobs SET attempts=?,state='running',updated_at=?
    WHERE id=? AND attempts=? AND state<>'done'`,
    )
    .bind(attempt, new Date().toISOString(), jobId, job.attempts)
    .run();
  if (claimed.meta.changes !== 1) return null;
  const prefix = documentRoot(job.layout, id) + '/';
  const versions = await documentTableQuery(db).first();
  // The deleting state fences new reservations. A writer can still have a put
  // in flight until its failed audit has drained in scheduled maintenance.
  const waiting =
    versions &&
    (await db
      .prepare(
        `SELECT 1 FROM operations o JOIN publications p ON p.id=o.publication_id
    LEFT JOIN publication_cleanup c ON c.audit_id=o.operation_id
    WHERE p.public_id=? AND p.kind='document' AND o.action='update-document'
      AND (o.result='pending' OR c.audit_id IS NOT NULL) LIMIT 1`,
      )
      .bind(id)
      .first());
  let status = waiting ? 'pending' : await cleanPrefix(bucket, prefix);
  if (status === 'done' && versions) status = await cleanPrefix(bucket, versionDirectory(id));
  const now = new Date().toISOString();
  if (status !== 'done') {
    const updated = await db
      .prepare(
        `UPDATE cleanup_jobs SET state=?,updated_at=?
      WHERE id=? AND state='running' AND attempts=?`,
      )
      .bind(status, now, jobId, attempt)
      .run();
    return updated.meta.changes === 1 ? { pending: true } : null;
  }

  const purge = versions
    ? [
        db
          .prepare(
            `UPDATE operations SET result='committed',finished_at=? WHERE action='delete-document-version'
    AND result='pending' AND publication_id=(SELECT p.id FROM publications p JOIN operations o ON p.id=o.publication_id
    WHERE o.operation_id=? AND p.public_id=? AND p.state='deleted')`,
          )
          .bind(now, job.operationId, tombstone),
        ...['document_versions', 'document_asset_ids'].map((table) =>
          db
            .prepare(
              `DELETE FROM ${table} WHERE publication_id=(SELECT p.id FROM publications p JOIN operations o ON p.id=o.publication_id
    WHERE o.operation_id=? AND p.public_id=? AND p.state='deleted')`,
            )
            .bind(job.operationId, tombstone),
        ),
      ]
    : [];
  const results = (
    await db.batch([
      db
        .prepare(
          `UPDATE publications SET state='deleted',public_id=?,revision=revision+1,updated_at=?,
      title=NULL,filename=NULL,note=NULL,display_name=NULL,actor_id=NULL,creation_op=NULL,
      favorite=0,archived=0,bytes=0,source='unknown'
      WHERE kind='document' AND public_id=? AND space_id=? AND state='deleting' AND revision=?
      AND id IN (SELECT o.publication_id FROM operations o JOIN cleanup_jobs j ON j.operation_id=o.operation_id
        WHERE j.id=? AND j.attempts=? AND j.state='running' AND o.result='pending')`,
        )
        .bind(tombstone, now, id, spaceId, revision, jobId, attempt),
      db
        .prepare(
          `UPDATE operations SET result='committed',finished_at=? WHERE operation_id=? AND result='pending'
      AND publication_id IN (SELECT id FROM publications WHERE kind='document' AND public_id=? AND state='deleted')`,
        )
        .bind(now, job.operationId, tombstone),
      db
        .prepare(
          `UPDATE cleanup_jobs SET state='done',updated_at=?
      WHERE id=? AND state='running' AND attempts=?
      AND operation_id IN (SELECT operation_id FROM operations WHERE operation_id=? AND result='committed')`,
        )
        .bind(now, jobId, attempt, job.operationId),
      ...purge,
    ])
  ).slice(0, 3);
  if (results.every((r) => r.meta.changes === 0)) return null;
  if (results.length !== 3 || results.some((r) => r.meta.changes !== 1))
    throw new Error('Incomplete cleanup');
  return { pending: false };
}
