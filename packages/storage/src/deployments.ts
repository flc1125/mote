import { generateSiteId, isSiteId, SITE_ENTRY } from '@mote/core';
import type { SiteManifest, SitePublishResult } from '@mote/protocol';
import type { CatalogDatabase } from './catalog.js';
import type { PublicationActor } from './documents.js';

interface SiteBucket {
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

interface Reservation {
  siteId: string;
  deploymentId: string;
  previewId: string;
  hostname: string;
  operationId: string;
  actor: PublicationActor;
}

async function reserve(db: CatalogDatabase, job: Reservation, fileCount: number, total: number) {
  const { siteId, hostname, operationId, deploymentId, previewId, actor } = job;
  const { actorId, spaceId, actorKind } = actor;
  // Unique constraints reserve all three identifiers before touching the bucket.
  const writes = await db.batch([
    db
      .prepare(
        `INSERT INTO publications (kind,public_id,space_id,actor_id,creation_op,source,layout,state,bytes)
    VALUES ('site',?,?,?,?,'rest','managed','pending',?)`,
      )
      .bind(siteId, spaceId, actorId, operationId, total),
    db.prepare('INSERT INTO sites(site_id,hostname) VALUES(?,?)').bind(siteId, hostname),
    db
      .prepare(
        `INSERT INTO deployments(site_id,deployment_id,actor_id,preview_id,version,manifest_key,file_count,bytes)
    VALUES (?,?,?,?,1,?,?,?)`,
      )
      .bind(
        siteId,
        deploymentId,
        actorId,
        previewId,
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
  ]);
  if (writes.length !== 4 || writes.some((row) => row.meta.changes !== 1))
    throw new Error('Site reservation failed');
}

async function writeSnapshot(bucket: SiteBucket, job: Reservation, files: PreparedSiteFile[]) {
  const { siteId, deploymentId } = job;
  const prefix = deploymentRoot(siteId, deploymentId);
  const write = async (key: string, data: string | Uint8Array) => {
    const saved = await bucket.put(prefix + key, data, { onlyIf: { etagDoesNotMatch: '*' } });
    if (saved === null) throw new Error('Snapshot already exists');
  };
  const manifest: SiteManifest = { version: 1, entry: SITE_ENTRY, siteId, deploymentId, files: [] };
  for (const { bytes, ...file } of files) {
    await write('files/' + file.path, bytes);
    manifest.files.push(file);
  }
  await write('manifest.json', JSON.stringify(manifest));
}

async function commit(db: CatalogDatabase, job: Reservation) {
  const { siteId, deploymentId, operationId, actor } = job;
  const now = new Date().toISOString();
  // Each transition depends on its predecessor. A zero-row update cannot
  // activate a publication. Both public hosts require an active publication.
  const writes = await db.batch([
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
        `UPDATE publications SET state='active',revision=revision+1,updated_at=?
     WHERE kind='site' AND public_id=? AND space_id=? AND creation_op=? AND revision=1 AND state='pending'
     AND id IN (SELECT publication_id FROM operations WHERE operation_id=? AND result='committed')`,
      )
      .bind(now, siteId, actor.spaceId, operationId, operationId),
  ]);
  if (writes.length !== 4 || writes.some((row) => row.meta.changes !== 1))
    throw new Error('Site commit failed');
}

async function committed(db: CatalogDatabase, job: Reservation) {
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

export async function createSite(
  db: CatalogDatabase,
  bucket: SiteBucket,
  actor: PublicationActor,
  domain: string,
  operationId: string,
  files: PreparedSiteFile[],
): Promise<SitePublishResult> {
  const siteId = generateSiteId();
  const deploymentId = generateSiteId();
  const hostname = siteId + '.' + domain;
  const job = { siteId, deploymentId, previewId: generateSiteId(), hostname, operationId, actor };
  await reserve(
    db,
    job,
    files.length,
    files.reduce((sum, file) => sum + file.size, 0),
  );
  await writeSnapshot(bucket, job, files);
  try {
    await commit(db, job);
  } catch (error) {
    // The acknowledgement can be lost after a successful transaction.
    if (!(await committed(db, job))) throw error;
  }
  return { siteId, deploymentId, version: 1, url: 'https://' + hostname };
}

export async function resolveSiteDeployment(
  db: CatalogDatabase,
  domain: string,
  id: string,
  preview: boolean,
) {
  if (!isSiteId(id)) return null;
  const row = await db
    .prepare(
      `SELECT s.site_id siteId,s.hostname,d.deployment_id deploymentId,d.manifest_key manifestKey
   FROM sites s JOIN publications p ON p.kind=s.kind AND p.public_id=s.site_id
   JOIN deployments d ON d.site_id=s.site_id
   WHERE p.state='active' AND p.layout='managed' AND s.current_deployment IS NOT NULL AND d.state='committed'
   AND ${preview ? 'd.preview_id=?' : 's.site_id=? AND d.deployment_id=s.current_deployment'}`,
    )
    .bind(id)
    .first<{ siteId: string; hostname: string; deploymentId: string; manifestKey: string }>();
  if (
    !row ||
    row.hostname !== row.siteId + '.' + domain ||
    !isSiteId(row.siteId) ||
    !isSiteId(row.deploymentId)
  )
    return null;
  const prefix = deploymentRoot(row.siteId, row.deploymentId);
  if (row.manifestKey !== prefix + 'manifest.json') return null;
  return { siteId: row.siteId, deploymentId: row.deploymentId, prefix };
}
