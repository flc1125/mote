import { isDocumentId, isSiteId } from '@mote/core';
import { hasPublicationRequests, type CatalogDatabase } from './catalog.js';
import { documentRoot } from './documents.js';
import { versionUploadRoot } from './document-roots.js';
import { cleanPrefixPage, type CleanupBucket } from './lifecycle.js';
import { DRAIN, LEASE, terminateOperation, unpublished } from './recovery.js';
import { deploymentRoot } from './snapshots.js';

type Cleanup = {
  audit_id: string;
  action: string;
  kind: 'document' | 'site';
  public_id: string;
  next_version: string;
  ready_at: number;
  swept: number;
};

async function cleanUpload(db: CatalogDatabase, bucket: CleanupBucket, job: Cleanup) {
  const { audit_id: op, action, kind, public_id: id, next_version: deploymentId } = job;
  if (kind === 'document' ? !isDocumentId(id) : !isSiteId(id) || !isSiteId(deploymentId))
    throw new Error('Invalid cleanup target');
  const update = action === 'update-document';
  if (
    update &&
    (kind !== 'document' ||
      deploymentId !== op ||
      (await db.prepare('SELECT 1 FROM document_versions WHERE ref=?').bind(op).first()))
  )
    throw new Error('Invalid document cleanup reservation');
  const prefix = update
    ? versionUploadRoot(id, op) + '/'
    : kind === 'document'
      ? documentRoot('managed', id) + '/'
      : deploymentRoot(id, deploymentId);
  // Serialize overlapping cron attempts. If a sweep itself loses its Worker,
  // the next attempt must observe a fresh quiet interval from scratch.
  const claimUntil = Date.now() + DRAIN;
  const claim = await db
    .prepare(
      `UPDATE publication_cleanup SET swept=0,ready_at=?
    WHERE audit_id=? AND ready_at=? AND swept=?`,
    )
    .bind(claimUntil, op, job.ready_at, job.swept)
    .run();
  if (claim.meta.changes !== 1) return;
  const { status, removed } = await cleanPrefixPage(bucket, prefix);
  // Lease expiry prevents starting another put, but a disconnected Worker
  // may have left a put in flight. Keep the exact reservation until two empty
  // observations a full drain apart. A late object restarts that interval.
  if (status !== 'done' || !job.swept || removed) {
    const done = status === 'done';
    await db
      .prepare('UPDATE publication_cleanup SET swept=?,ready_at=? WHERE audit_id=? AND ready_at=?')
      .bind(Number(done), Date.now() + (done ? DRAIN : 0), op, claimUntil)
      .run();
    return;
  }
  const held = `EXISTS(SELECT 1 FROM publication_cleanup WHERE audit_id=? AND ready_at=? AND swept=0)`;
  if (action !== 'publish') {
    // Keep deployment reservations in the audit even on failure. That
    // prevents any future writer from acquiring this same deployment ID.
    await db.batch([
      db
        .prepare(
          `UPDATE operations SET result='failed',finished_at=? WHERE operation_id=? AND result='pending' AND ${held}`,
        )
        .bind(new Date().toISOString(), op, op, claimUntil),
      db
        .prepare(
          `DELETE FROM publication_cleanup WHERE audit_id=? AND ready_at=?
        AND EXISTS(SELECT 1 FROM operations WHERE operation_id=? AND result='failed')`,
        )
        .bind(op, claimUntil, op),
    ]);
    return;
  }
  const owned = `EXISTS(SELECT 1 FROM publications WHERE creation_op=? AND state='pending' AND public_id=?) AND ${held}`;
  const owner = [op, id, op, claimUntil];
  await db.batch([
    ...(kind === 'site'
      ? [
          db
            .prepare(
              `DELETE FROM deployments WHERE site_id=? AND deployment_id=? AND state='pending' AND ${owned}`,
            )
            .bind(id, deploymentId, ...owner),
          db
            .prepare(
              `DELETE FROM sites WHERE site_id=? AND current_deployment IS NULL AND ${owned}`,
            )
            .bind(id, ...owner),
        ]
      : []),
    db
      .prepare(`DELETE FROM operations WHERE operation_id=? AND result<>'committed' AND ${owned}`)
      .bind(op, ...owner),
    db
      .prepare(
        `DELETE FROM publications WHERE creation_op=? AND public_id=? AND state='pending'
         AND NOT EXISTS(SELECT 1 FROM operations WHERE operation_id=?)`,
      )
      .bind(op, id, op),
  ]);
}

// Untracked Site uploads have no receipt. The reservation time bounds the
// writer, but only the exact unpublished audit authorizes a cleanup. Fence
// even an older writer by failing its claim in the same batch as enqueue.
async function expireSiteUploads(db: CatalogDatabase, now: number) {
  const due = new Date(now - LEASE).toISOString();
  const { results } = await db
    .prepare(
      `SELECT o.operation_id FROM operations o
    WHERE o.result='pending' AND o.action IN ('deploy','save-draft') AND o.created_at<=?
      AND NOT EXISTS(SELECT 1 FROM publication_requests WHERE audit_id=o.operation_id)
      AND NOT EXISTS(SELECT 1 FROM publication_cleanup WHERE audit_id=o.operation_id)
      AND EXISTS(
        SELECT 1 FROM publications p
        JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
        LEFT JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=o.next_version
        WHERE p.id=o.publication_id AND o.expected_revision<=p.revision
          AND s.current_deployment<>o.next_version AND ${unpublished})
    ORDER BY o.created_at LIMIT 10`,
    )
    .bind(due)
    .all<{ operation_id: string }>();
  if (!results.length) return;
  // A commit or another scheduled run may have won after the indexed read.
  // Never leave a cleanup job behind if D1 skipped the corresponding fence.
  const fencedAt = Date.now();
  const ids = JSON.stringify(results.map((row) => row.operation_id));
  const pending = `operation_id IN (SELECT value FROM json_each(?)) AND result='pending'
    AND NOT EXISTS(SELECT 1 FROM publication_requests WHERE audit_id=operations.operation_id)`;
  const queued = `EXISTS(SELECT 1 FROM publication_cleanup WHERE audit_id=operations.operation_id)`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO publication_cleanup(audit_id,ready_at)
        SELECT operation_id,? FROM operations WHERE ${pending} AND NOT ${queued}`,
      )
      .bind(fencedAt + DRAIN, ids),
    db
      .prepare(`UPDATE operations SET result='failed',finished_at=? WHERE ${pending} AND ${queued}`)
      .bind(new Date(fencedAt).toISOString(), ids),
    db
      .prepare(
        `INSERT INTO publication_cleanup(audit_id,ready_at) SELECT NULL,0
        WHERE EXISTS(SELECT 1 FROM operations WHERE ${pending} AND ${queued})`,
      )
      .bind(ids),
  ]);
}

// One bounded cron pass. Queries never run this path. Revocation precedes
// verification in the same transaction, even if the audit is inconsistent.
export async function maintainOperations(db: CatalogDatabase, bucket: CleanupBucket) {
  if (!(await hasPublicationRequests(db))) return;
  const now = Date.now();
  const { results: expired } = await db
    .prepare(
      `SELECT digest FROM publication_requests
    WHERE status='pending' AND executor IS NOT NULL AND lease_until<=? ORDER BY lease_until LIMIT 10`,
    )
    .bind(now)
    .all<{ digest: string }>();
  for (const { digest } of expired) {
    await db.batch([
      db
        .prepare(
          `UPDATE publication_requests SET executor=NULL WHERE digest=? AND status='pending' AND lease_until<=?`,
        )
        .bind(digest, now),
      ...terminateOperation(db, digest, now, 'OPERATION_EXPIRED'),
    ]);
  }
  await expireSiteUploads(db, now);
  // Only reclaim a prefix owned by this exact failed audit. A deployment
  // missing from the current pointer can still be live history or a draft.
  const { results: jobs } = await db
    .prepare(
      `SELECT c.audit_id,c.ready_at,c.swept,o.action,p.kind,p.public_id,o.next_version
    FROM publication_cleanup c JOIN operations o ON o.operation_id=c.audit_id
    JOIN publications p ON p.id=o.publication_id
    LEFT JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
    LEFT JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=o.next_version
    WHERE c.ready_at<=? AND ${unpublished} ORDER BY c.ready_at LIMIT 10`,
    )
    .bind(now)
    .all<Cleanup>();
  for (const job of jobs) await cleanUpload(db, bucket, job);
  await db.batch([
    db
      .prepare(
        `UPDATE publication_requests SET subject_digest=NULL,space_digest=NULL,action=NULL,status=NULL,
      executor=NULL,lease_until=NULL,audit_id=NULL,publication_id=NULL,expected_revision=NULL,version=NULL,
      base_version=NULL,access_mode=NULL,expires_at=NULL,generated=NULL,error_code=NULL,finished_at=NULL,retain_until=NULL
      WHERE digest IN (SELECT digest FROM publication_requests WHERE retain_until<=? ORDER BY retain_until LIMIT 100)`,
      )
      .bind(now),
    db
      .prepare(
        'DELETE FROM publication_limits WHERE scope IN (SELECT scope FROM publication_limits WHERE reset_at<=? LIMIT 100)',
      )
      .bind(now),
  ]);
}
