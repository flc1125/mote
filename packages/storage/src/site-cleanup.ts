import { isSiteId } from '@mote/core';
import { capabilityTombstone, hasPublicationRequests, type CatalogDatabase } from './catalog.js';
import { cleanPrefix, type CleanupBucket } from './lifecycle.js';
import { deploymentRoot } from './snapshots.js';
import type { SiteOwnerTarget } from './deployments.js';

// Only use this after a successful scoped enqueue or lookup. A concurrent
// retry or a whole-site cleanup may already have fulfilled this exact job.
export async function siteCleanupProgress(db: CatalogDatabase, jobId: number) {
  const job = await db
    .prepare('SELECT state FROM cleanup_jobs WHERE id=?')
    .bind(jobId)
    .first<{ state: string }>();
  if (!job) throw new Error('Missing cleanup job');
  return { pending: job.state !== 'done' };
}

type CleanupTarget = SiteOwnerTarget & { deploymentId?: string; draft?: boolean };
export async function resumeSiteCleanup(
  db: CatalogDatabase,
  bucket: CleanupBucket,
  jobId: number,
  target: CleanupTarget,
) {
  const { siteId, domain, spaceId, revision, deploymentId } = target;
  if (!isSiteId(siteId)) return null;
  if (deploymentId === undefined) return resumeWholeSite(db, bucket, jobId, target);
  if (!isSiteId(deploymentId)) return null;
  const job = await db
    .prepare(
      `SELECT o.operation_id operationId,j.attempts,j.state,d.preview_id previewId
    FROM cleanup_jobs j JOIN operations o ON j.operation_id=o.operation_id
    JOIN publications p ON p.id=o.publication_id JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
    JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=o.previous_version
    WHERE j.id=? AND p.space_id=? AND s.site_id=? AND s.hostname=? AND p.layout='managed' AND p.revision=?
      AND o.action=? AND ((o.result='pending' AND j.state<>'done' AND d.state='deleting') OR (j.state='done' AND d.state='deleted' AND o.result='committed'))
      AND p.state IN ('active','disabled')
      AND s.current_deployment<>d.deployment_id AND d.deployment_id=?`,
    )
    .bind(
      jobId,
      spaceId,
      siteId,
      siteId + '.' + domain,
      revision,
      target.draft ? 'discard-draft' : 'delete-version',
      deploymentId,
    )
    .first<{ operationId: string; attempts: number; state: string; previewId: string }>();
  if (job?.state === 'done') return { pending: false };
  if (!job || !isSiteId(job.previewId)) return null;
  const attempt = await claimAttempt(db, jobId, job.attempts);
  if (!attempt) return siteCleanupProgress(db, jobId);
  const status = await cleanPrefix(bucket, deploymentRoot(siteId, deploymentId));
  if (status !== 'done') return recordProgress(db, jobId, attempt, status);
  const now = new Date().toISOString();
  const { operationId } = job;
  const completed = "EXISTS(SELECT 1 FROM cleanup_jobs WHERE id=? AND attempts=? AND state='done')";
  const digest = await capabilityTombstone(job.previewId);
  const writes = await db.batch([
    db
      .prepare(
        `UPDATE cleanup_jobs SET state='done',updated_at=? WHERE id=? AND state='running' AND attempts=?
      AND EXISTS(SELECT 1 FROM deployments WHERE site_id=? AND deployment_id=? AND state='deleting')`,
      )
      .bind(now, jobId, attempt, siteId, deploymentId),
    db
      .prepare(
        `INSERT INTO retired_previews(digest) SELECT ? FROM deployments
       WHERE site_id=? AND deployment_id=? AND state='deleting' AND ${completed}`,
      )
      .bind(digest, siteId, deploymentId, jobId, attempt),
    db
      .prepare(
        `UPDATE deployments SET state='deleted',preview_id='deleted:'||deployment_id,actor_id='',manifest_key='',file_count=0,bytes=0,committed_at=NULL
      WHERE site_id=? AND deployment_id=? AND state='deleting' AND ${completed}
      AND EXISTS (SELECT 1 FROM retired_previews WHERE digest=?)`,
      )
      .bind(siteId, deploymentId, jobId, attempt, digest),
    ...(target.draft
      ? [
          db
            .prepare(
              `DELETE FROM site_drafts WHERE site_id=? AND deployment_id=? AND ${completed}
       AND EXISTS(SELECT 1 FROM deployments WHERE site_id=? AND deployment_id=? AND state='deleted')`,
            )
            .bind(siteId, deploymentId, jobId, attempt, siteId, deploymentId),
        ]
      : []),
    db
      .prepare(
        `UPDATE operations SET result='committed',finished_at=? WHERE operation_id=? AND result='pending' AND ${completed}
      AND EXISTS(SELECT 1 FROM deployments WHERE site_id=? AND deployment_id=? AND state='deleted')
      ${target.draft ? 'AND NOT EXISTS(SELECT 1 FROM site_drafts WHERE site_id=? AND deployment_id=?)' : ''}`,
      )
      .bind(
        now,
        operationId,
        jobId,
        attempt,
        siteId,
        deploymentId,
        ...(target.draft ? [siteId, deploymentId] : []),
      ),
    db
      .prepare(
        `UPDATE operations SET result=NULL WHERE operation_id=? AND result='pending'
      AND EXISTS(SELECT 1 FROM cleanup_jobs WHERE id=? AND state='done')`,
      )
      .bind(operationId, jobId),
  ]);
  return writes[0]?.meta.changes === 1 ? { pending: false } : siteCleanupProgress(db, jobId);
}

async function claimAttempt(db: CatalogDatabase, jobId: number, previous: number) {
  const claim = await db
    .prepare(
      `UPDATE cleanup_jobs SET attempts=attempts+1,state='running',updated_at=?
    WHERE id=? AND attempts=? AND state<>'done'`,
    )
    .bind(new Date().toISOString(), jobId, previous)
    .run();
  return claim.meta.changes === 1 ? previous + 1 : null;
}

async function recordProgress(
  db: CatalogDatabase,
  jobId: number,
  attempt: number,
  status: 'pending' | 'failed',
) {
  const saved = await db
    .prepare(
      `UPDATE cleanup_jobs SET state=?,updated_at=?
      WHERE id=? AND state='running' AND attempts=?`,
    )
    .bind(status, new Date().toISOString(), jobId, attempt)
    .run();
  return saved.meta.changes === 1 ? { pending: true } : siteCleanupProgress(db, jobId);
}

async function resumeWholeSite(
  db: CatalogDatabase,
  bucket: CleanupBucket,
  jobId: number,
  target: SiteOwnerTarget,
) {
  const { siteId, domain, spaceId, revision } = target;
  const tombstone = await capabilityTombstone(siteId);
  // A timed-out untracked writer has lost its commit right, but a put
  // already sent to R2 may still arrive during the cleanup drain.
  const draining = (await hasPublicationRequests(db))
    ? 'OR EXISTS(SELECT 1 FROM publication_cleanup WHERE audit_id=w.operation_id)'
    : '';
  const job = await db
    .prepare(
      `SELECT j.state,j.attempts,p.id publicationId,o.operation_id operationId,
    EXISTS(SELECT 1 FROM operations w WHERE w.publication_id=p.id AND w.action IN ('deploy','save-draft')
      AND (w.result='pending' ${draining})) uploading
    FROM cleanup_jobs j JOIN operations o ON j.operation_id=o.operation_id JOIN publications p ON o.publication_id=p.id
    WHERE j.id=? AND o.action='delete' AND p.kind='site' AND p.layout='managed' AND p.space_id=?
    AND ((p.state='deleting' AND p.revision=? AND p.public_id=? AND o.result='pending' AND j.state<>'done'
      AND EXISTS(SELECT 1 FROM sites s WHERE s.site_id=p.public_id AND s.hostname=?))
    OR (p.state='deleted' AND p.revision=? AND p.public_id=? AND j.state='done' AND o.result='committed'))`,
    )
    .bind(jobId, spaceId, revision, siteId, siteId + '.' + domain, revision + 1, tombstone)
    .first<{
      state: string;
      attempts: number;
      publicationId: number;
      operationId: string;
      uploading: number;
    }>();
  if (!job) return null;
  if (job.state === 'done') return { pending: false };
  const attempt = await claimAttempt(db, jobId, job.attempts);
  if (!attempt) return siteCleanupProgress(db, jobId);
  // No new deploy can reserve a deleting site. Drain existing writers before
  // listing, including uploads that will lose their final revision check.
  if (job.uploading) return recordProgress(db, jobId, attempt, 'pending');
  const status = await cleanPrefix(bucket, 'sites/' + siteId + '/');
  if (status !== 'done') return recordProgress(db, jobId, attempt, status);

  // Retain only irreversible reservations. Bound the hash work and the JSON
  // parameter per request even when a site has years of history.
  const { results } = await db
    .prepare(
      `SELECT preview_id id FROM deployments
    WHERE site_id=? AND state<>'deleted' LIMIT 100`,
    )
    .bind(siteId)
    .all<{ id: string }>();
  const hashes = JSON.stringify(
    Object.fromEntries(
      await Promise.all(results.map(async ({ id }) => [id, await capabilityTombstone(id)])),
    ),
  );
  const running =
    "EXISTS(SELECT 1 FROM cleanup_jobs WHERE id=? AND state='running' AND attempts=?)";
  const guard = [jobId, attempt];
  const { publicationId, operationId } = job;
  const now = new Date().toISOString();
  // Older managed instances can still delete before applying migration 0005.
  const aliases = await db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='site_aliases'")
    .first();
  const result = await db.batch([
    db
      .prepare(`UPDATE sites SET current_deployment=NULL WHERE site_id=? AND ${running}`)
      .bind(siteId, ...guard),
    db
      .prepare(
        `INSERT OR IGNORE INTO retired_previews(digest) SELECT value FROM json_each(?) WHERE ${running}`,
      )
      .bind(hashes, ...guard),
    db
      .prepare(
        `DELETE FROM deployments WHERE site_id=? AND ${running} AND (state='deleted'
      OR preview_id IN (SELECT key FROM json_each(?) JOIN retired_previews ON digest=value))`,
      )
      .bind(siteId, ...guard, hashes),
    ...(aliases
      ? [
          db
            .prepare(
              `UPDATE site_aliases SET state='retired',hostname=NULL,site_id=NULL WHERE site_id=? AND ${running}`,
            )
            .bind(siteId, ...guard),
        ]
      : []),
    db
      .prepare(
        `DELETE FROM sites WHERE site_id=? AND ${running}
      AND NOT EXISTS(SELECT 1 FROM deployments WHERE site_id=?)`,
      )
      .bind(siteId, ...guard, siteId),
    db
      .prepare(
        `UPDATE publications SET state='deleted',public_id=?,revision=revision+1,updated_at=?,
      title=NULL,filename=NULL,note=NULL,display_name=NULL,actor_id=NULL,creation_op=NULL,
      favorite=0,archived=0,bytes=0,source='unknown'
      WHERE id=? AND state='deleting' AND ${running} AND NOT EXISTS (SELECT 1 FROM sites WHERE site_id=?)`,
      )
      .bind(tombstone, now, publicationId, ...guard, siteId),
    // The whole-site operation also fulfills any unfinished single-version jobs.
    db
      .prepare(
        `UPDATE operations SET result='committed',finished_at=? WHERE publication_id=?
      AND action IN ('delete','delete-version','discard-draft') AND result='pending'
      AND EXISTS (SELECT 1 FROM publications WHERE id=? AND state='deleted') AND ${running}`,
      )
      .bind(now, publicationId, publicationId, ...guard),
    db
      .prepare(
        `UPDATE cleanup_jobs SET state='done',updated_at=? WHERE state<>'done'
      AND operation_id IN (SELECT operation_id FROM operations WHERE publication_id=?
        AND action IN ('delete','delete-version','discard-draft') AND result='committed') AND ${running}`,
      )
      .bind(now, publicationId, ...guard),
    db
      .prepare(
        `UPDATE operations SET result=NULL WHERE operation_id=? AND
      NOT EXISTS(SELECT 1 FROM sites WHERE site_id=?) AND
      (result<>'committed' OR NOT EXISTS(SELECT 1 FROM cleanup_jobs WHERE id=? AND state='done'))`,
      )
      .bind(operationId, siteId, jobId),
  ]);
  if (result[0]?.meta.changes !== 1) return siteCleanupProgress(db, jobId);
  // The publication tombstone precedes the final three audit and job statements.
  if (result.at(-4)?.meta.changes === 1) return { pending: false };
  return recordProgress(db, jobId, attempt, 'pending');
}
