import { generateSiteId, isSiteDomain } from '@mote/core';
import { ManagementError, type DraftSaved } from '@mote/protocol';
import { advanceSiteChange, capabilityTombstone } from './catalog.js';
import {
  failChange,
  freshPreview,
  reserveChange,
  siteUpdateTarget,
  uploadHeld,
  type SiteTarget,
} from './deployments.js';
import { deploymentRoot, writeSnapshot, type PreparedSiteFile } from './snapshots.js';
import type { DraftScope } from './drafts.js';
import { checkOperationWrite } from './recovery.js';
import { commitOperation, committedOperation } from './recovery-transaction.js';

interface DraftTarget extends SiteTarget {
  baseVersion: number;
  generation: number;
}

export function previewUrl(domain: string, ref: string) {
  return 'https://admin.' + domain + '/#draft=' + ref;
}

export async function prepareDraft(
  scope: DraftScope,
  siteId: string,
  beforeRead?: number,
): Promise<DraftTarget> {
  const { db, actorId, spaceId, domain } = scope;
  if (!scope.writable || !isSiteDomain(domain)) throw new ManagementError('FORBIDDEN');
  const target = await siteUpdateTarget(
    db,
    { actorKind: 'user', actorId, spaceId },
    domain,
    siteId,
    scope.aliases,
  );
  if (!target) throw new ManagementError('TARGET_UNAVAILABLE');
  if (beforeRead !== undefined && target.lastChange > beforeRead)
    throw new ManagementError('REVISION_CONFLICT');
  const base = await db
    .prepare(
      `SELECT d.version baseVersion,s.live_generation generation
 FROM sites s JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=s.current_deployment
 JOIN publications p ON p.kind=s.kind AND p.public_id=s.site_id
 WHERE s.site_id=? AND d.deployment_id=? AND p.revision=?`,
    )
    .bind(siteId, target.current, target.revision)
    .first<{ baseVersion: number; generation: number }>();
  if (!base) throw new ManagementError('REVISION_CONFLICT');
  return { ...target, ...base };
}

export async function saveDraft(
  scope: DraftScope,
  target: DraftTarget,
  files: PreparedSiteFile[],
): Promise<DraftSaved> {
  const { db, domain, spaceId, bucket } = scope;
  const {
    siteId,
    hostname,
    revision,
    baseVersion,
    generation,
    current,
    nextVersion: version,
  } = target;
  if (
    !scope.writable ||
    hostname !== siteId + '.' + domain ||
    spaceId !== target.actor.spaceId ||
    scope.actorId !== target.actor.actorId
  )
    throw new ManagementError('FORBIDDEN');
  const deploymentId = generateSiteId();
  const operationId = crypto.randomUUID();
  const ref = generateSiteId();
  const previewId = generateSiteId();
  const written: string[] = [];
  const receipt: DraftSaved = {
    status: 'draft',
    siteId,
    deploymentId,
    version,
    baseVersion,
    liveVersion: baseVersion,
    revision: revision + 1,
    previewUrl: previewUrl(domain, ref),
  };
  const lease = await reserveChange(db, {
    target,
    operationId,
    deploymentId,
    action: 'save-draft',
    operation: scope.operation,
  });
  if (!lease) throw new ManagementError('REVISION_CONFLICT');
  try {
    await writeSnapshot(
      bucket,
      { siteId, deploymentId },
      files,
      scope.operation ? undefined : written,
      lease,
    );
    const now = new Date().toISOString();
    const accepted = `FROM operations WHERE operation_id=? AND result='committed'`;
    const reserved = await capabilityTombstone('draft:' + ref);
    const statements = [
      db
        .prepare(
          `UPDATE operations SET result='committed',finished_at=?
 WHERE operation_id=? AND result='pending' AND action='save-draft' AND previous_version=? AND next_version=?
 ${scope.operation ? '' : `AND ${uploadHeld}`}
 AND EXISTS(SELECT 1 FROM publications p JOIN sites s ON s.site_id=p.public_id AND s.kind=p.kind
 WHERE p.id=operations.publication_id AND p.revision=operations.expected_revision
 AND p.state='active' AND p.layout='managed' AND p.space_id=?
 AND s.site_id=? AND s.hostname=? AND s.current_deployment=operations.previous_version AND s.live_generation=?
 AND (SELECT MAX(version)+1 FROM deployments WHERE site_id=s.site_id)=?)`,
        )
        .bind(
          now,
          operationId,
          current,
          deploymentId,
          spaceId,
          siteId,
          hostname,
          generation,
          version,
        ),
      db
        .prepare(
          `INSERT INTO deployments(site_id,deployment_id,actor_id,preview_id,version,state,manifest_key,file_count,bytes)
 SELECT ?,next_version,actor_id,${freshPreview},?,'pending',?,?,? ${accepted}`,
        )
        .bind(
          siteId,
          previewId,
          await capabilityTombstone(previewId),
          version,
          deploymentRoot(siteId, deploymentId) + 'manifest.json',
          files.length,
          files.reduce((total, file) => total + file.size, 0),
          operationId,
        ),
      db
        .prepare(
          `INSERT INTO site_drafts(site_id,deployment_id,base_deployment,base_version,base_live_generation,ref,saved_at)
 SELECT ?,next_version,previous_version,?,?,?,? ${accepted}`,
        )
        .bind(siteId, baseVersion, generation, ref, now, operationId),
      // Retire private origins on allocation, including across whole-site deletion.
      db
        .prepare(`INSERT INTO retired_previews(digest) SELECT ? ${accepted}`)
        .bind(reserved, operationId),
      db
        .prepare(
          `UPDATE publications SET revision=revision+1,updated_at=?,${advanceSiteChange}
 WHERE id=(SELECT publication_id ${accepted}) AND revision=?`,
        )
        .bind(now, operationId, revision),
      db
        .prepare(
          `UPDATE operations SET result=NULL WHERE operation_id=? AND result='committed'
 AND NOT EXISTS(SELECT 1 FROM publications p JOIN site_drafts f ON f.site_id=p.public_id
 WHERE p.id=operations.publication_id AND p.revision=operations.expected_revision+1
 AND f.deployment_id=operations.next_version AND EXISTS(SELECT 1 FROM retired_previews WHERE digest=?))`,
        )
        .bind(operationId, reserved),
    ];
    checkOperationWrite(lease);
    const writes = await commitOperation(
      db,
      scope.operation,
      'save-draft',
      operationId,
      statements,
    );
    if (writes[0]?.meta.changes !== 1) throw new ManagementError('REVISION_CONFLICT');
    return receipt;
  } catch (error) {
    // Fence the pending write first. A lost response may mean it committed.
    if (scope.operation) {
      if (await committedOperation(db, scope.operation, operationId)) return receipt;
      throw error;
    }
    const released = Date.now() < lease.until && (await failChange(db, operationId));
    const result = await db
      .prepare('SELECT result FROM operations WHERE operation_id=? AND next_version=?')
      .bind(operationId, deploymentId)
      .first<{ result: string }>();
    if (result?.result === 'committed') return receipt;
    // If maintenance won the fence it owns cleanup, including late puts.
    if (released && result?.result === 'failed' && written.length)
      await bucket.delete(written).catch(() => {});
    throw error;
  }
}
