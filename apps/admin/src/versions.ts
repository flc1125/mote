import { isSiteId } from '@mote/core';
import {
  rollbackSite,
  deleteHistoricalVersion,
  resumeSiteCleanup,
  siteCleanupProgress,
} from '@mote/storage';
import type { AdminBindings, Owner } from './auth.js';
import { aliasFields, publicationTarget, InvalidRequest, type Input } from './catalog.js';

function versionTarget(owner: Owner, input: Input) {
  const { siteId, deploymentId, revision } = input;
  if (
    !isSiteId(siteId) ||
    !isSiteId(deploymentId) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw new InvalidRequest();
  return {
    siteId,
    deploymentId,
    revision,
    domain: owner.siteDomain,
    spaceId: owner.spaceId,
    actorId: owner.actorId,
  };
}

export async function rollbackVersion(env: AdminBindings, owner: Owner, input: Input) {
  return rollbackSite(env.CATALOG, env.DOCUMENTS, versionTarget(owner, input));
}

export async function deleteVersion(env: AdminBindings, owner: Owner, input: Input) {
  const target = versionTarget(owner, input);
  if (input.confirmSiteId !== target.siteId || input.confirmId !== target.deploymentId)
    throw new InvalidRequest();
  const job = await deleteHistoricalVersion(env.CATALOG, target);
  if (!job) return null;
  const result = await resumeSiteCleanup(env.CATALOG, env.DOCUMENTS, job.jobId, {
    ...target,
    revision: job.revision,
  });
  // A later edit can supersede our revision, but the deletion was accepted.
  return result ?? siteCleanupProgress(env.CATALOG, job.jobId);
}

export async function retryVersion(env: AdminBindings, owner: Owner, input: Input) {
  const { jobId } = input;
  if (typeof jobId !== 'number' || !Number.isSafeInteger(jobId) || jobId < 1)
    throw new InvalidRequest();
  return resumeSiteCleanup(env.CATALOG, env.DOCUMENTS, jobId, versionTarget(owner, input));
}

export async function siteVersions(env: AdminBindings, owner: Owner, input: Input) {
  const { id, spaceId, revision } = publicationTarget(owner, input, true);
  const before = input.before ?? null;
  if (
    before !== null &&
    (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 1)
  )
    throw new InvalidRequest();
  const limit = 20;
  const { results } = await env.CATALOG.prepare(
    `SELECT d.version,d.deployment_id deploymentId,d.file_count fileCount,d.bytes,
    d.committed_at committedAt,d.state,d.deployment_id=s.current_deployment live,
    CASE WHEN d.state='committed' AND p.state='active' THEN d.preview_id END preview,
    ${owner.aliases.readable ? "(SELECT hostname FROM site_aliases WHERE site_id=s.site_id AND state='bound')" : 'NULL'} aliasHost,
    j.id jobId,j.state jobState,j.attempts
    FROM publications p JOIN sites s ON p.kind=s.kind AND s.site_id=p.public_id
    LEFT JOIN deployments d ON d.site_id=s.site_id AND d.state IN ('committed','deleting') AND (? IS NULL OR d.version<?)
      AND NOT EXISTS (SELECT 1 FROM operations x WHERE d.state='deleting' AND x.publication_id=p.id AND x.action='discard-draft'
        AND x.result='pending' AND x.previous_version=d.deployment_id)
    LEFT JOIN operations o ON d.state='deleting' AND o.publication_id=p.id AND o.action='delete-version'
      AND o.previous_version=d.deployment_id AND o.result='pending'
    LEFT JOIN cleanup_jobs j ON j.operation_id=o.operation_id
    WHERE p.state IN ('active','disabled') AND p.layout='managed' AND p.revision=? AND p.space_id=? AND s.site_id=? AND s.hostname=?
    ORDER BY d.version DESC LIMIT ?`,
  )
    .bind(before, before, revision, spaceId, id, id + '.' + owner.siteDomain, limit + 1)
    .all<{
      aliasHost: string | null;
      fileCount: number;
      bytes: number;
      committedAt: string;
      state: string;
      jobId: number | null;
      jobState: string | null;
      attempts: number | null;
      deploymentId: string | null;
      version: number;
      preview: string | null;
      live: number;
    }>();
  if (!results.length) return null;
  const versions = results
    .slice(0, limit)
    .filter((r) => r.deploymentId !== null)
    .map(({ preview, live, ...version }) => {
      if (!isSiteId(version.deploymentId) || (preview !== null && !isSiteId(preview)))
        throw new Error('Invalid version');
      return {
        deploymentId: version.deploymentId,
        version: version.version,
        fileCount: version.fileCount,
        bytes: version.bytes,
        committedAt: version.committedAt,
        state: version.state,
        jobId: version.jobId,
        jobState: version.jobState,
        attempts: version.attempts,
        current: Boolean(live),
        previewUrl: preview ? 'https://v-' + preview + '.' + owner.siteDomain : null,
      };
    });
  return {
    ...aliasFields(results[0]!.aliasHost, owner.siteDomain, owner.aliases.reserved),
    versions,
    next: results.length > limit ? versions.at(-1)?.version : null,
  };
}
