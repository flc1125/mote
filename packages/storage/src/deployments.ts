import { activation, readerPolicy, type PreparedAccess, type ReaderPolicy } from './access.js';
import { aliasHostname, generateSiteId, isSiteId, type AliasPolicy } from '@mote/core';
import { AliasConflict } from './aliases.js';
import type { SitePublishResult } from '@mote/protocol';
import {
  deploymentRoot,
  writeSnapshot,
  verifySnapshot,
  type PreparedSiteFile,
  type SiteBucket,
  type SnapshotReader,
} from './snapshots.js';
import { advanceSiteChange, capabilityTombstone, type CatalogDatabase } from './catalog.js';
import { mutatePublication } from './management.js';
import type { PublicationActor } from './documents.js';
import { checkOperationWrite, LEASE, type OperationLease } from './recovery.js';
import { bindOperation, commitOperation, committedOperation } from './recovery-transaction.js';

export { deploymentRoot, readSnapshotManifest, type PreparedSiteFile } from './snapshots.js';

// Fail the reservation inside the batch on a retired capability. Live names
// are protected by the existing UNIQUE constraints.
export const freshPreview =
  '(SELECT ? WHERE NOT EXISTS(SELECT 1 FROM retired_previews WHERE digest=?))';

interface Reservation {
  siteId: string;
  deploymentId: string;
  previewId: string;
  hostname: string;
  operationId: string;
  actor: PublicationActor;
  source: 'rest' | 'mcp-http';
  alias?: string;
  access?: PreparedAccess;
  operation?: OperationLease;
}

async function reserve(db: CatalogDatabase, job: Reservation, fileCount: number, total: number) {
  const { siteId, hostname, operationId, deploymentId, previewId, actor } = job;
  const { actorId, spaceId, actorKind } = actor;
  const binding = bindOperation(db, job.operation, 'create-site', operationId, 1);
  // Unique constraints reserve all three identifiers before touching the bucket.
  const writes = await db.batch([
    db
      .prepare(
        `INSERT INTO publications (kind,public_id,space_id,actor_id,creation_op,source,layout,state,bytes)
    SELECT 'site',?,?,?,?,?,'managed','pending',? WHERE NOT EXISTS (SELECT 1 FROM publications WHERE kind='site' AND public_id=?)`,
      )
      .bind(
        siteId,
        spaceId,
        actorId,
        operationId,
        job.source,
        total,
        await capabilityTombstone(siteId),
      ),
    db.prepare('INSERT INTO sites(site_id,hostname) VALUES(?,?)').bind(siteId, hostname),
    db
      .prepare(
        `INSERT INTO deployments(site_id,deployment_id,actor_id,preview_id,version,manifest_key,file_count,bytes)
    VALUES (?,?,?,${freshPreview},1,?,?,?)`,
      )
      .bind(
        siteId,
        deploymentId,
        actorId,
        previewId,
        await capabilityTombstone(previewId),
        deploymentRoot(siteId, deploymentId) + 'manifest.json',
        fileCount,
        total,
      ),
    db
      .prepare(
        `INSERT INTO operations(operation_id,publication_id,actor_kind,actor_id,action,next_version,result)
    SELECT creation_op,id,?,actor_id,'publish',?,'pending' FROM publications WHERE creation_op=? AND kind='site'`,
      )
      .bind(actorKind, deploymentId, operationId),
    ...binding,
  ]);
  if (
    writes.length !== 4 + binding.length ||
    writes.slice(0, 4).some((row) => row.meta.changes !== 1)
  )
    throw new Error('Site reservation failed');
}

async function commit(db: CatalogDatabase, job: Reservation) {
  const { siteId, deploymentId, operationId, actor } = job;
  const now = new Date().toISOString();
  // Each transition depends on its predecessor. A zero-row update cannot
  // activate a publication. Both public hosts require an active publication.
  const statements = [
    db
      .prepare(
        `UPDATE deployments SET state='committed',committed_at=?
     WHERE site_id=? AND deployment_id=? AND state='pending' AND version=1
     AND EXISTS(SELECT 1 FROM publications p JOIN operations o ON p.id=o.publication_id
       WHERE p.kind='site' AND p.public_id=? AND p.space_id=? AND p.state='pending' AND p.revision=1
       AND p.creation_op=? AND o.operation_id=p.creation_op AND o.next_version=? AND o.result='pending')`,
      )
      .bind(now, siteId, deploymentId, siteId, actor.spaceId, operationId, deploymentId),
    db
      .prepare(
        `UPDATE sites SET current_deployment=? WHERE site_id=? AND current_deployment IS NULL
     AND EXISTS(SELECT 1 FROM deployments WHERE site_id=? AND deployment_id=? AND state='committed')`,
      )
      .bind(deploymentId, siteId, siteId, deploymentId),
    db
      .prepare(
        `UPDATE operations SET result='committed',finished_at=? WHERE operation_id=? AND result='pending'
     AND EXISTS(SELECT 1 FROM sites WHERE site_id=? AND current_deployment=?)`,
      )
      .bind(now, operationId, siteId, deploymentId),
    db
      .prepare(
        `UPDATE publications SET state='active',revision=revision+1,updated_at=?,${advanceSiteChange}
     WHERE kind='site' AND public_id=? AND space_id=? AND creation_op=? AND revision=1 AND state='pending'
     AND id IN (SELECT publication_id FROM operations WHERE operation_id=? AND result='committed')`,
      )
      .bind(now, siteId, actor.spaceId, operationId, operationId),
  ];
  if (job.alias) {
    // Claim only at activation. A unique constraint failure rolls back
    // the pointer, publication and audit as well as the name.
    statements.push(
      db
        .prepare(
          `INSERT INTO site_aliases(digest,site_id,hostname,state)
        SELECT ?,public_id,?,'bound' FROM publications
        WHERE creation_op=? AND state='active' AND public_id=? AND kind='site'`,
        )
        .bind(await capabilityTombstone(job.alias), job.alias, operationId, siteId),
      db
        .prepare(
          `UPDATE operations SET result=NULL WHERE operation_id=? AND NOT EXISTS
        (SELECT 1 FROM site_aliases a JOIN publications p ON p.public_id=a.site_id
         WHERE p.id=operations.publication_id AND p.state='active' AND a.hostname=? AND a.state='bound')`,
        )
        .bind(operationId, job.alias),
    );
  }
  const access = activation(db, operationId, job.access);
  statements.push(...access.writes);
  const writes = await commitOperation(db, job.operation, 'create-site', operationId, statements, {
    generated: !!job.access?.generated,
  });
  if (
    writes.length !== statements.length ||
    writes.slice(0, job.alias ? 5 : 4).some((row) => row.meta.changes !== 1)
  )
    throw new Error('Site commit failed');
  return access.receipt;
}

async function committed(db: CatalogDatabase, job: Reservation) {
  if (job.operation) return committedOperation(db, job.operation, job.operationId);
  return db
    .prepare(
      `SELECT 1 FROM publications p JOIN operations o ON p.id=o.publication_id
   JOIN sites s ON s.site_id=p.public_id JOIN deployments d ON s.site_id=d.site_id AND s.current_deployment=d.deployment_id
   WHERE p.kind='site' AND p.public_id=? AND p.state='active' AND p.space_id=? AND p.creation_op=?
   AND o.operation_id=p.creation_op AND o.result='committed' AND o.next_version=d.deployment_id
   AND d.deployment_id=? AND d.state='committed'`,
    )
    .bind(job.siteId, job.actor.spaceId, job.operationId, job.deploymentId)
    .first();
}

// A lost acknowledgement is not proof of failure. Claim only our own
// pending operation before deleting keys we actually wrote.
async function discardUnpublished(
  db: CatalogDatabase,
  bucket: { delete(keys: string[]): Promise<void> },
  job: Reservation,
  keys: string[],
) {
  const { operationId, siteId, deploymentId } = job;
  const failed = await db
    .prepare(
      `UPDATE operations SET result='failed',finished_at=?
   WHERE operation_id=? AND result='pending' AND next_version=? AND publication_id IN
   (SELECT id FROM publications WHERE kind='site' AND public_id=? AND state='pending' AND creation_op=?)`,
    )
    .bind(new Date().toISOString(), operationId, deploymentId, siteId, operationId)
    .run();
  if (!failed.meta.changes) return false;
  if (keys.length) await bucket.delete(keys);
  await db.batch([
    db
      .prepare("DELETE FROM deployments WHERE site_id=? AND deployment_id=? AND state='pending'")
      .bind(siteId, deploymentId),
    db.prepare('DELETE FROM sites WHERE site_id=? AND current_deployment IS NULL').bind(siteId),
    db.prepare("DELETE FROM operations WHERE operation_id=? AND result='failed'").bind(operationId),
    db
      .prepare("DELETE FROM publications WHERE creation_op=? AND state='pending'")
      .bind(operationId),
  ]);
  return true;
}

export async function createSite(
  db: CatalogDatabase,
  bucket: SiteBucket & { delete(keys: string[]): Promise<void> },
  actor: PublicationActor,
  domain: string,
  operationId: string,
  files: PreparedSiteFile[],
  source: Reservation['source'] = 'rest',
  subdomain?: string,
  access?: PreparedAccess,
  operation?: OperationLease,
): Promise<SitePublishResult> {
  const alias = subdomain === undefined ? undefined : aliasHostname(subdomain, domain);
  if (alias === null) throw new AliasConflict();
  const taken = async () =>
    alias &&
    (await db
      .prepare('SELECT 1 FROM site_aliases WHERE digest=?')
      .bind(await capabilityTombstone(alias))
      .first());
  if (await taken()) throw new AliasConflict();
  const siteId = generateSiteId();
  const deploymentId = generateSiteId();
  const hostname = siteId + '.' + domain;
  const job = {
    siteId,
    deploymentId,
    previewId: generateSiteId(),
    hostname,
    operationId,
    actor,
    source,
    alias,
    access,
    operation,
  };
  await reserve(
    db,
    job,
    files.length,
    files.reduce((sum, file) => sum + file.size, 0),
  );
  const written: string[] = [];
  let receipt;
  try {
    await writeSnapshot(
      bucket,
      job,
      files,
      !operation && (alias || access) ? written : undefined,
      operation,
    );
    receipt = await commit(db, job);
  } catch (error) {
    if (!operation && (alias || access) && (await discardUnpublished(db, bucket, job, written))) {
      if (await taken()) throw new AliasConflict();
      throw error;
    }
    // The acknowledgement can be lost after a successful transaction.
    if (!(await committed(db, job))) {
      if (operation && (await taken())) throw new AliasConflict();
      throw error;
    }
    if (access) throw error;
  }
  return {
    siteId,
    deploymentId,
    version: 1,
    ...receipt,
    url: 'https://' + hostname,
    ...(alias ? { customUrl: 'https://' + alias } : {}),
  };
}

export async function resolveSiteDeployment(
  db: CatalogDatabase,
  domain: string,
  id: string,
  preview: boolean,
  aliases?: AliasPolicy,
) {
  const alias =
    !preview && !isSiteId(id) && aliases?.readable
      ? aliasHostname(id, domain, aliases.reserved)
      : null;
  if (!alias && !isSiteId(id)) return null;
  const row = await db
    .prepare(
      `SELECT p.*,s.site_id siteId,s.hostname,d.deployment_id deploymentId,d.manifest_key manifestKey
   FROM sites s JOIN publications p ON p.kind=s.kind AND p.public_id=s.site_id
   JOIN deployments d ON d.site_id=s.site_id
   ${alias ? "JOIN site_aliases a ON a.site_id=s.site_id AND a.state='bound'" : ''}
   WHERE p.state='active' AND p.layout='managed' AND s.current_deployment IS NOT NULL AND d.state='committed'
   AND ${preview ? 'd.preview_id=?' : (alias ? 'a.hostname=?' : 's.site_id=?') + ' AND d.deployment_id=s.current_deployment'}`,
    )
    .bind(alias ?? id)
    .first<
      ReaderPolicy & { siteId: string; hostname: string; deploymentId: string; manifestKey: string }
    >();
  if (
    !row ||
    row.hostname !== row.siteId + '.' + domain ||
    !isSiteId(row.siteId) ||
    !isSiteId(row.deploymentId)
  )
    return null;
  const prefix = deploymentRoot(row.siteId, row.deploymentId);
  if (row.manifestKey !== prefix + 'manifest.json') return null;
  return { siteId: row.siteId, deploymentId: row.deploymentId, prefix, ...readerPolicy(row) };
}

export interface SiteTarget {
  siteId: string;
  hostname: string;
  revision: number;
  current: string;
  lastChange: number;
  customHostname?: string | null;
  nextVersion: number;
  actor: PublicationActor;
}

export async function siteUpdateTarget(
  db: CatalogDatabase,
  actor: PublicationActor,
  domain: string,
  siteId: string,
  aliases?: AliasPolicy,
): Promise<SiteTarget | null> {
  if (!isSiteId(siteId)) return null;
  const hostname = siteId + '.' + domain;
  // Use the high-water mark, including retained deletion records. Rolling the
  // live pointer back must never cause a version number to be reused.
  const row = await db
    .prepare(
      `SELECT p.revision,p.site_change AS lastChange,s.current_deployment AS current,
    ${aliases?.readable ? "(SELECT hostname FROM site_aliases WHERE site_id=s.site_id AND state='bound') AS customHostname," : ''}
    (SELECT max(version)+1 FROM deployments WHERE site_id=s.site_id) AS nextVersion
    FROM publications p JOIN sites s ON p.kind=s.kind AND s.site_id=p.public_id
    JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=s.current_deployment
    WHERE s.site_id=? AND s.hostname=? AND p.space_id=? AND p.layout='managed'
    AND p.state='active' AND d.state='committed'`,
    )
    .bind(siteId, hostname, actor.spaceId)
    .first<
      Pick<SiteTarget, 'revision' | 'current' | 'nextVersion' | 'lastChange' | 'customHostname'>
    >();
  if (
    row?.customHostname &&
    aliasHostname(row.customHostname.split('.')[0], domain, aliases?.reserved) !==
      row.customHostname
  )
    throw new Error('Invalid alias binding');
  return row ? { ...row, siteId, hostname, actor } : null;
}

interface SiteChange {
  target: SiteTarget;
  operationId: string;
  deploymentId: string;
  action: 'deploy' | 'rollback' | 'save-draft';
  operation?: OperationLease;
}

// Without a public request ID, the audit itself is the lease. Start the
// local clock before reserving so R2 puts stop no later than D1's deadline.
export const uploadHeld = `created_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-${LEASE / 1000} seconds')`;

export async function reserveChange(db: CatalogDatabase, change: SiteChange) {
  const { target, operationId, deploymentId, action } = change;
  const lease = change.operation ?? { until: Date.now() + LEASE };
  const { actor, siteId, hostname, revision, current } = target;
  const insert = db
    .prepare(
      `INSERT INTO operations
    (operation_id,publication_id,actor_kind,actor_id,action,previous_version,next_version,result,expected_revision)
    SELECT ?,p.id,?,?,?,?,?,'pending',p.revision FROM publications p
    JOIN sites s ON p.kind=s.kind AND s.site_id=p.public_id
    WHERE s.site_id=? AND s.hostname=? AND p.space_id=? AND p.layout='managed'
      AND p.state='active' AND p.revision=? AND s.current_deployment=?
      AND (?='rollback' OR (
        NOT EXISTS(SELECT 1 FROM deployments d WHERE d.site_id=s.site_id AND d.deployment_id=?)
        AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.publication_id=p.id AND o.action IN ('deploy','save-draft') AND o.next_version=?)))`,
    )
    .bind(
      operationId,
      actor.actorKind,
      actor.actorId,
      action,
      current,
      deploymentId,
      siteId,
      hostname,
      actor.spaceId,
      revision,
      current,
      action,
      deploymentId,
      deploymentId,
    );
  if (change.operation && action !== 'rollback') {
    const [write] = await db.batch([
      insert,
      ...bindOperation(
        db,
        change.operation,
        action === 'deploy' ? 'deploy-site' : 'save-draft',
        operationId,
        target.nextVersion,
      ),
    ]);
    return write?.meta.changes === 1 ? lease : null;
  }
  const write = await insert.run().catch(async (error) => {
    // D1 may have reserved the upload even if the reply was lost. Only
    // close this reservation, never a pre-existing operation with that ID.
    await db
      .prepare(
        `UPDATE operations SET result='failed',finished_at=? WHERE operation_id=?
        AND next_version=? AND result='pending' AND action=? AND expected_revision=?`,
      )
      .bind(new Date().toISOString(), operationId, deploymentId, action, revision)
      .run();
    throw error;
  });
  return write.meta.changes === 1 ? lease : null;
}

export async function failChange(db: CatalogDatabase, operationId: string) {
  const result = await db
    .prepare(
      `UPDATE operations SET result='failed',finished_at=?
    WHERE operation_id=? AND result='pending' AND (action='rollback' OR ${uploadHeld})`,
    )
    .bind(new Date().toISOString(), operationId)
    .run();
  return result.meta.changes === 1;
}

interface NewSnapshot {
  previewId: string;
  bytes: number;
  fileCount: number;
}

// Claim the revision and move the pointer in one D1 transaction. The operation
// ID gates every subsequent write, including when the claim affects zero rows.
async function deploymentWrites(
  db: CatalogDatabase,
  change: SiteChange,
  snapshot: NewSnapshot | null,
) {
  const { target, operationId, deploymentId } = change;
  const { siteId, hostname, current, actor, revision, nextVersion } = target;
  // Continue serving established Sites during a rolling migration.
  const drafts = await db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='site_drafts'")
    .first();
  const now = new Date().toISOString();
  const writes = [
    db
      .prepare(
        `UPDATE operations SET result='committed',finished_at=?
      WHERE operation_id=? AND result='pending' AND previous_version=? AND next_version=?
      ${snapshot && !change.operation ? `AND ${uploadHeld}` : ''}
      AND EXISTS (SELECT 1 FROM publications p JOIN sites s ON s.site_id=p.public_id AND s.kind=p.kind
        WHERE p.id=operations.publication_id AND p.revision=operations.expected_revision
        AND p.state='active' AND p.layout='managed' AND p.space_id=?
        AND s.site_id=? AND s.hostname=? AND s.current_deployment=operations.previous_version)
      AND (action='deploy' OR EXISTS (SELECT 1 FROM deployments d WHERE d.site_id=? AND d.deployment_id=operations.next_version AND d.state='committed'))`,
      )
      .bind(now, operationId, current, deploymentId, actor.spaceId, siteId, hostname, siteId),
  ];
  if (snapshot)
    writes.push(
      db
        .prepare(
          `INSERT INTO deployments(site_id,deployment_id,actor_id,preview_id,version,state,manifest_key,file_count,bytes,committed_at)
      SELECT ?,next_version,actor_id,${freshPreview},?,'committed',?,?,?,? FROM operations
      WHERE operation_id=? AND result='committed'`,
        )
        .bind(
          siteId,
          snapshot.previewId,
          await capabilityTombstone(snapshot.previewId),
          nextVersion,
          deploymentRoot(siteId, deploymentId) + 'manifest.json',
          snapshot.fileCount,
          snapshot.bytes,
          now,
          operationId,
        ),
    );
  writes.push(
    db
      .prepare(
        `UPDATE sites SET current_deployment=?${drafts ? ',live_generation=live_generation+1' : ''} WHERE site_id=? AND current_deployment=?
       AND EXISTS (SELECT 1 FROM operations WHERE operation_id=? AND result='committed')`,
      )
      .bind(deploymentId, siteId, current, operationId),
    db
      .prepare(
        `UPDATE publications SET revision=revision+1, updated_at=?, ${advanceSiteChange},
       bytes=(SELECT bytes FROM deployments WHERE site_id=? AND deployment_id=?)
       WHERE id=(SELECT publication_id FROM operations WHERE operation_id=? AND result='committed')
       AND revision=?`,
      )
      .bind(now, siteId, deploymentId, operationId, revision),
    // A skipped UPDATE does not abort SQLite. Enforce both postconditions
    // before commit using the existing NOT NULL constraint on operations.result.
    db
      .prepare(
        `UPDATE operations SET result=NULL WHERE operation_id=? AND result='committed'
      AND NOT EXISTS (SELECT 1 FROM publications p JOIN sites s ON p.kind=s.kind AND p.public_id=s.site_id
        WHERE p.id=operations.publication_id AND p.revision=operations.expected_revision+1
        AND s.current_deployment=operations.next_version)`,
      )
      .bind(operationId),
  );
  return writes;
}

async function switchDeployment(
  db: CatalogDatabase,
  change: SiteChange,
  snapshot: NewSnapshot | null,
) {
  const {
    target: { siteId, actor, revision },
    operationId,
    deploymentId,
  } = change;
  try {
    const writes = await deploymentWrites(db, change, snapshot);
    const result = await commitOperation(db, change.operation, 'deploy-site', operationId, writes);
    if (result[0]?.meta.changes === 0) {
      if (!change.operation) await failChange(db, operationId);
      const stillValid = await db
        .prepare(
          "SELECT 1 FROM publications WHERE kind='site' AND public_id=? AND state='active' AND revision=? AND space_id=?",
        )
        .bind(siteId, revision, actor.spaceId)
        .first();
      if (stillValid) throw new Error('Site change was not applied');
      return false;
    }
    if (
      result.length !== writes.length ||
      result.slice(0, -1).some((row) => row.meta.changes !== 1)
    )
      throw new Error('Incomplete site change');
    return true;
  } catch (error) {
    // A successful switch may already have been superseded when a response
    // is lost. Reconcile the operation, not the latest public pointer.
    if (change.operation) {
      if (await committedOperation(db, change.operation, operationId)) return true;
      throw error;
    }
    await failChange(db, operationId);
    const committed = await db
      .prepare(
        `SELECT 1 FROM operations o JOIN publications p ON p.id=o.publication_id
       WHERE o.operation_id=? AND o.result='committed' AND o.next_version=?
       AND p.kind='site' AND p.public_id=? AND p.space_id=?`,
      )
      .bind(operationId, deploymentId, siteId, actor.spaceId)
      .first();
    if (!committed) throw error;
    return true;
  }
}

export async function updateSite(
  db: CatalogDatabase,
  bucket: SiteBucket,
  target: SiteTarget,
  operationId: string,
  files: PreparedSiteFile[],
  operation?: OperationLease,
): Promise<SitePublishResult | null> {
  const { siteId, hostname, nextVersion } = target;
  const deploymentId = generateSiteId();
  const change: SiteChange = { target, operationId, deploymentId, action: 'deploy', operation };
  const lease = await reserveChange(db, change);
  if (!lease) return null;
  try {
    await writeSnapshot(bucket, { siteId, deploymentId }, files, undefined, lease);
    checkOperationWrite(lease);
  } catch (error) {
    // Once the writer expires, maintenance owns the entire upload prefix.
    if (!operation && Date.now() < lease.until) await failChange(db, operationId);
    throw error;
  }
  const switched = await switchDeployment(db, change, {
    previewId: generateSiteId(),
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    fileCount: files.length,
  });
  return switched
    ? {
        siteId,
        url: 'https://' + hostname,
        deploymentId,
        version: nextVersion,
        ...(target.customHostname ? { customUrl: 'https://' + target.customHostname } : {}),
      }
    : null;
}

export interface SiteOwnerTarget {
  domain: string;
  siteId: string;
  revision: number;
  spaceId: string;
  actorId: string;
}

interface RollbackTarget extends SiteOwnerTarget {
  deploymentId: string;
}

export async function deleteHistoricalVersion(db: CatalogDatabase, input: RollbackTarget) {
  const { siteId, deploymentId } = input;
  if (!isSiteId(siteId) || !isSiteId(deploymentId)) return null;
  const result = await mutatePublication(
    db,
    { ...input, id: siteId, kind: 'site' },
    'delete-version',
    ['active', 'disabled'],
    '',
    [],
    deploymentId,
  );
  if (!result?.jobId) return null;
  return { jobId: result.jobId, revision: result.revision };
}

// Only the Admin handler supplies the authenticated owner and the revision
// that was displayed when the owner chose this historical deployment.
export async function rollbackSite(
  db: CatalogDatabase,
  bucket: SnapshotReader,
  input: RollbackTarget,
) {
  const { siteId, deploymentId, revision, spaceId, actorId, domain } = input;
  if (!isSiteId(deploymentId)) return null;
  const target = await siteUpdateTarget(
    db,
    { actorKind: 'user', spaceId, actorId },
    domain,
    siteId,
  );
  if (!target || target.revision !== revision || target.current === deploymentId) return null;
  const previous = await db
    .prepare(
      `SELECT version, bytes, file_count AS fileCount, manifest_key AS manifestKey
    FROM deployments WHERE site_id=? AND deployment_id=? AND state='committed'`,
    )
    .bind(siteId, deploymentId)
    .first<{ version: number; bytes: number; fileCount: number; manifestKey: string }>();
  if (!previous || !(await verifySnapshot(bucket, { siteId, deploymentId }, previous))) return null;

  const operationId = crypto.randomUUID();
  const change: SiteChange = { target, deploymentId, operationId, action: 'rollback' };
  if (!(await reserveChange(db, change)) || !(await switchDeployment(db, change, null)))
    return null;
  return { siteId, deploymentId, version: previous.version, revision: revision + 1, operationId };
}
