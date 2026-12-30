import { isDocumentId, isSiteId } from '@mote/core';
import { advanceSiteChange, hasPublicationRequests, type CatalogDatabase } from './catalog.js';

export type Target = ({ kind?: 'document' } | { kind: 'site'; domain: string }) & {
  id: string;
  spaceId: string;
  actorId: string;
  revision: number;
};

export type Edit =
  | { action: 'edit'; displayName: string; note: string }
  | { action: 'archive' | 'favorite'; value: boolean };

// The audit insert claims one specific revision. All later statements in the
// same D1 batch depend on the unique operation ID, including the zero-row case.
export async function mutatePublication(
  db: CatalogDatabase,
  target: Target,
  action: string,
  allowed: readonly string[],
  assignment: string,
  values: unknown[],
  deploymentId?: string,
  additional?: (operation: string) => ReturnType<CatalogDatabase['prepare']>[],
) {
  const { id, spaceId, actorId, revision } = target;
  const site = target.kind === 'site';
  if (site ? !isSiteId(id) : !isDocumentId(id)) throw new Error('Invalid publication');
  const discard = action === 'discard-draft';
  const cleanup = action === 'delete' || action === 'delete-version' || discard;
  const deploymentState = discard ? 'pending' : 'committed';
  const scope = site
    ? `AND EXISTS (SELECT 1 FROM sites s
    WHERE s.site_id=p.public_id AND s.hostname=? AND p.layout='managed' AND s.current_deployment IS NOT NULL
    ${
      deploymentId
        ? `AND EXISTS(SELECT 1 FROM deployments d WHERE d.site_id=s.site_id AND d.deployment_id=? AND d.state='${deploymentState}' AND d.deployment_id<>s.current_deployment
      ${discard ? 'AND EXISTS(SELECT 1 FROM site_drafts f WHERE f.site_id=d.site_id AND f.deployment_id=d.deployment_id)' : ''})`
        : ''
    })`
    : '';
  const operationId = crypto.randomUUID();
  const now = new Date().toISOString();
  const writes = [
    db
      .prepare(
        `INSERT INTO operations(operation_id,publication_id,actor_kind,actor_id,action,result,finished_at,previous_version,expected_revision)
      SELECT ?,id,'user',?,?,?,?,?,revision FROM publications p
      WHERE kind=? AND public_id=? AND space_id=? AND revision=? AND state IN (${allowed.map(() => '?').join(',')}) ${scope}`,
      )
      .bind(
        operationId,
        actorId,
        action,
        cleanup ? 'pending' : 'committed',
        cleanup ? null : now,
        deploymentId ?? null,
        target.kind ?? 'document',
        id,
        spaceId,
        revision,
        ...allowed,
        ...(site ? [id + '.' + target.domain] : []),
        ...(deploymentId ? [deploymentId] : []),
      ),
    db
      .prepare(
        `UPDATE publications SET ${assignment ? assignment + ',' : ''} revision=revision+1, updated_at=?${site ? ', ' + advanceSiteChange : ''}
      WHERE id=(SELECT publication_id FROM operations WHERE operation_id=?) AND revision=?`,
      )
      .bind(...values, now, operationId, revision),
  ];
  if (deploymentId)
    writes.push(
      db
        .prepare(
          `UPDATE deployments SET state='deleting' WHERE site_id=? AND deployment_id=? AND state='${deploymentState}'
    AND EXISTS(SELECT 1 FROM operations WHERE operation_id=?)`,
        )
        .bind(id, deploymentId, operationId),
    );
  if (cleanup)
    writes.push(
      db
        .prepare(
          `INSERT INTO cleanup_jobs(operation_id)
    SELECT operation_id FROM operations o JOIN publications p ON p.id=o.publication_id
    WHERE o.operation_id=? AND p.revision=o.expected_revision+1 AND
    ${deploymentId ? `EXISTS(SELECT 1 FROM deployments d WHERE d.site_id=p.public_id AND d.deployment_id=o.previous_version AND d.state='deleting')` : `p.state='deleting'`}`,
        )
        .bind(operationId),
    );
  const required = writes.length;
  if (additional) writes.push(...additional(operationId));
  // Withdraw a receipt as soon as deletion is authorized. R2 cleanup can
  // finish much later. Existing installations may predate recovery support.
  if (cleanup && (await hasPublicationRequests(db))) {
    const affected = `status='committed' AND publication_id=(SELECT publication_id FROM operations WHERE operation_id=?)
      ${deploymentId ? 'AND version=(SELECT version FROM deployments WHERE site_id=? AND deployment_id=?)' : ''}`;
    const args = deploymentId ? [operationId, id, deploymentId] : [operationId];
    writes.push(
      db
        .prepare(
          `UPDATE publication_requests SET audit_id=NULL,publication_id=NULL,expected_revision=NULL,
        version=NULL,base_version=NULL,access_mode=NULL,expires_at=NULL,generated=NULL WHERE ${affected}`,
        )
        .bind(...args),
      db
        .prepare(
          `INSERT INTO publication_requests(digest) SELECT NULL
        WHERE EXISTS(SELECT 1 FROM publication_requests WHERE ${affected})`,
        )
        .bind(...args),
    );
  }
  // Zero matching rows do not abort D1. Force a constraint violation on a
  // partial mutation so neither revocation nor a stray job can be committed.
  writes.push(
    db
      .prepare(
        `UPDATE operations SET result=NULL WHERE operation_id=? AND (
    NOT EXISTS (SELECT 1 FROM publications p WHERE p.id=operations.publication_id AND p.revision=operations.expected_revision+1)
    ${cleanup ? 'OR NOT EXISTS (SELECT 1 FROM cleanup_jobs j WHERE j.operation_id=operations.operation_id)' : ''})`,
      )
      .bind(operationId),
  );
  const results = await db.batch(writes);
  if (results[0]?.meta.changes === 0) return null;
  if (
    results.length !== writes.length ||
    results.slice(0, required).some((r) => r.meta.changes !== 1)
  )
    throw new Error('Incomplete catalog change');
  const job = cleanup
    ? await db
        .prepare('SELECT id FROM cleanup_jobs WHERE operation_id=?')
        .bind(operationId)
        .first<{ id: number }>()
    : null;
  if (cleanup && !job) throw new Error('Missing cleanup job');
  return { operationId, revision: revision + 1, ...(job ? { jobId: job.id } : {}) };
}

export function editPublication(db: CatalogDatabase, target: Target, edit: Edit) {
  const states = ['active', 'disabled'];
  if (edit.action === 'edit')
    return mutatePublication(db, target, edit.action, states, 'display_name=?,note=?', [
      edit.displayName.trim() || null,
      edit.note || null,
    ]);
  return mutatePublication(
    db,
    target,
    edit.action,
    states,
    edit.action === 'archive' ? 'archived=?' : 'favorite=?',
    [Number(edit.value)],
  );
}

export const editDocument = editPublication;
