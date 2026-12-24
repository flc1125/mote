import { isSiteId, type AliasPolicy } from '@mote/core';
import {
  ManagementError,
  type DraftList,
  type DraftRequest,
  type DraftResult,
} from '@mote/protocol';
import { advanceSiteChange, type CatalogDatabase } from './catalog.js';
import { previewUrl } from './draft-save.js';
import type { CleanupBucket } from './lifecycle.js';
import { mutatePublication } from './management.js';
import { managePublication } from './settings.js';
import { resumeSiteCleanup, siteCleanupProgress } from './site-cleanup.js';
import { verifySnapshot, type SiteBucket, type SnapshotReader } from './snapshots.js';
import type { OperationLease } from './recovery.js';
import { commitOperation } from './recovery-transaction.js';

export { prepareDraft, saveDraft } from './draft-save.js';

export interface DraftScope {
  db: CatalogDatabase;
  bucket: SiteBucket & SnapshotReader & CleanupBucket;
  spaceId: string;
  actorId: string;
  domain: string;
  aliases: AliasPolicy;
  writable: boolean;
  operation?: OperationLease;
}

type DraftRow = {
  deploymentId: string;
  version: number;
  baseVersion: number;
  generation: number;
  ref: string;
  fileCount: number;
  bytes: number;
  savedAt: string;
  manifestKey: string;
  stale: number;
  cleanupPending: number;
};

export async function manageDraft(scope: DraftScope, request: DraftRequest): Promise<DraftResult> {
  const { db, domain, spaceId, actorId, writable } = scope;
  const { id: siteId, action } = request;
  const listing = action === 'list-drafts';
  if (!listing && !writable) throw new ManagementError('FORBIDDEN');
  const settings = await managePublication(
    { ...scope, sites: true, canEditAccess: false, canEditAliases: false },
    { action: 'settings', kind: 'site', id: siteId },
  );
  if (!('version' in settings) || !settings.version)
    throw new ManagementError('TARGET_UNAVAILABLE');
  const { url, customUrl, state, expired, access, version: liveVersion, revision } = settings;
  if (!listing && request.revision !== revision) throw new ManagementError('REVISION_CONFLICT');
  const live = { siteId, url, ...(customUrl ? { customUrl } : {}), access, expired };
  // An empty list is a valid result. Recheck the revision even on an empty
  // page so that a CLI walking multiple pages never confirms a mixed view.
  const { results } = await db
    .prepare(
      `SELECT f.deployment_id deploymentId,f.saved_at savedAt,f.base_version baseVersion,
 f.ref,d.version,d.file_count fileCount,d.bytes,d.manifest_key manifestKey,s.live_generation generation,
 d.state='deleting' cleanupPending,
 (s.current_deployment<>f.base_deployment OR s.live_generation<>f.base_live_generation) stale
 FROM site_drafts f JOIN deployments d ON d.site_id=f.site_id AND d.deployment_id=f.deployment_id
 JOIN sites s ON s.site_id=f.site_id
 WHERE f.site_id=? AND d.state IN ('pending','deleting') AND ${listing ? 'd.version<?' : 'd.deployment_id=?'}
 ORDER BY d.version DESC LIMIT 21`,
    )
    .bind(siteId, listing ? (request.before ?? Number.MAX_SAFE_INTEGER) : request.deploymentId)
    .all<DraftRow>();
  if (
    !(await db
      .prepare(
        "SELECT 1 FROM publications WHERE kind='site' AND public_id=? AND space_id=? AND revision=?",
      )
      .bind(siteId, spaceId, revision)
      .first())
  )
    throw new ManagementError('REVISION_CONFLICT');
  if (listing) {
    const items = results.slice(0, 20).map((row): DraftList['items'][number] => {
      const { deploymentId, version, baseVersion, fileCount, bytes, savedAt, ref } = row;
      const stale = Boolean(row.stale);
      const cleanupPending = Boolean(row.cleanupPending);
      const available = state === 'active' && !cleanupPending;
      const actions: DraftList['items'][number]['actions'] = [];
      if (writable && !cleanupPending) {
        if (available && !stale) actions.push('promote');
        actions.push('discard');
      }
      return {
        deploymentId,
        version,
        baseVersion,
        fileCount,
        bytes,
        savedAt,
        stale,
        cleanupPending,
        actions,
        ...(available ? { previewUrl: previewUrl(domain, ref) } : {}),
      };
    });
    return {
      status: 'drafts',
      ...live,
      revision,
      state,
      liveVersion,
      items,
      nextBefore: results.length > 20 ? items[19]!.version : null,
    };
  }
  const row = results[0];
  if (!row) throw new ManagementError('TARGET_UNAVAILABLE');
  if (row.version !== request.version || row.cleanupPending)
    throw new ManagementError('STATE_CONFLICT');
  const { deploymentId, version } = row;
  const target = { siteId, deploymentId, revision: revision + 1 };
  if (action === 'discard-draft') {
    if (request.confirmDeploymentId !== deploymentId) throw new ManagementError('INVALID_ARGUMENT');
    const job = await mutatePublication(
      db,
      { kind: 'site', id: siteId, domain, spaceId, actorId, revision },
      action,
      ['active', 'disabled'],
      '',
      [],
      deploymentId,
    );
    if (!job?.jobId) throw new ManagementError('REVISION_CONFLICT');
    const progress = await cleanup(scope, job.jobId, target);
    return { status: 'discarded', ...target, version, cleanupPending: progress.pending };
  }
  if (state !== 'active') throw new ManagementError('STATE_CONFLICT');
  if (row.stale) throw new ManagementError('DRAFT_STALE');
  if (!(await verifySnapshot(scope.bucket, { siteId, deploymentId }, row)))
    throw new ManagementError('STATE_CONFLICT');
  await promote(scope, siteId, revision, row);
  return {
    status: 'live',
    ...live,
    version,
    deploymentId,
    revision: revision + 1,
    expired: access.expiresAt !== null && Date.parse(access.expiresAt) <= Date.now(),
  };
}

// A promotion consumes a specific verified snapshot. Claim, commit, pointer,
// current metadata, grant revocation and audit all succeed or fail together.
async function promote(scope: DraftScope, siteId: string, revision: number, row: DraftRow) {
  const { db, actorId, domain, spaceId } = scope;
  const { deploymentId, version, generation } = row;
  const operationId = crypto.randomUUID();
  const now = new Date().toISOString();
  const claimed = `EXISTS(SELECT 1 FROM operations WHERE operation_id=? AND result='committed')`;
  const statements = [
    db
      .prepare(
        `INSERT INTO operations(operation_id,publication_id,actor_kind,actor_id,action,previous_version,next_version,result,expected_revision,finished_at)
 SELECT ?,p.id,'user',?,'promote-draft',s.current_deployment,d.deployment_id,'committed',p.revision,?
 FROM publications p JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
 JOIN site_drafts f ON f.site_id=s.site_id JOIN deployments d ON d.site_id=f.site_id AND d.deployment_id=f.deployment_id
 WHERE p.space_id=? AND p.layout='managed' AND p.state='active' AND p.revision=?
 AND s.site_id=? AND s.hostname=? AND s.current_deployment=f.base_deployment
 AND s.live_generation=f.base_live_generation AND s.live_generation=?
 AND d.deployment_id=? AND d.version=? AND d.state='pending'`,
      )
      .bind(
        operationId,
        actorId,
        now,
        spaceId,
        revision,
        siteId,
        siteId + '.' + domain,
        generation,
        deploymentId,
        version,
      ),
    db
      .prepare(
        `UPDATE deployments SET state='committed',committed_at=? WHERE site_id=? AND deployment_id=? AND state='pending' AND ${claimed}`,
      )
      .bind(now, siteId, deploymentId, operationId),
    db
      .prepare(
        `UPDATE sites SET current_deployment=?,live_generation=live_generation+1 WHERE site_id=? AND ${claimed}`,
      )
      .bind(deploymentId, siteId, operationId),
    db
      .prepare(
        `UPDATE publications SET revision=revision+1,updated_at=?,bytes=?,${advanceSiteChange}
 WHERE id=(SELECT publication_id FROM operations WHERE operation_id=?) AND revision=?`,
      )
      .bind(now, row.bytes, operationId, revision),
    db
      .prepare(`DELETE FROM site_drafts WHERE site_id=? AND deployment_id=? AND ${claimed}`)
      .bind(siteId, deploymentId, operationId),
    db
      .prepare(
        `UPDATE operations SET result=NULL WHERE operation_id=? AND NOT EXISTS(
 SELECT 1 FROM publications p JOIN sites s ON s.site_id=p.public_id AND s.kind=p.kind
 WHERE p.id=operations.publication_id AND p.revision=operations.expected_revision+1
 AND s.current_deployment=operations.next_version AND s.live_generation=?
 AND NOT EXISTS(SELECT 1 FROM site_drafts WHERE site_id=s.site_id AND deployment_id=s.current_deployment))`,
      )
      .bind(operationId, generation + 1),
  ];
  const writes = await commitOperation(
    db,
    scope.operation,
    'promote-draft',
    operationId,
    statements,
    { version },
  );
  if (writes[0]?.meta.changes !== 1) throw new ManagementError('REVISION_CONFLICT');
}

async function cleanup(
  scope: DraftScope,
  jobId: number,
  target: { siteId: string; deploymentId: string; revision: number },
) {
  const { db, bucket, actorId, spaceId, domain } = scope;
  return (
    (await resumeSiteCleanup(db, bucket, jobId, {
      ...target,
      actorId,
      spaceId,
      domain,
      draft: true,
    })) ?? siteCleanupProgress(db, jobId)
  );
}

export async function retryDraftCleanup(
  scope: DraftScope,
  siteId: string,
  deploymentId: string,
  revision: number,
) {
  // Admin may drain a previously authorized deletion during a read-only
  // rollback. The scoped lookup cannot enqueue or retarget any deletion.
  if (!isSiteId(siteId) || !isSiteId(deploymentId)) throw new ManagementError('INVALID_ARGUMENT');
  const job = await scope.db
    .prepare(
      `SELECT j.id FROM cleanup_jobs j JOIN operations o ON o.operation_id=j.operation_id
 JOIN publications p ON p.id=o.publication_id JOIN sites s ON s.site_id=p.public_id AND s.kind=p.kind
 WHERE o.action='discard-draft' AND o.previous_version=? AND o.result='pending'
 AND p.space_id=? AND s.site_id=? AND s.hostname=? AND p.state IN ('active','disabled') AND p.revision=?`,
    )
    .bind(deploymentId, scope.spaceId, siteId, siteId + '.' + scope.domain, revision)
    .first<{ id: number }>();
  if (!job) throw new ManagementError('REVISION_CONFLICT');
  return cleanup(scope, job.id, { siteId, deploymentId, revision });
}
