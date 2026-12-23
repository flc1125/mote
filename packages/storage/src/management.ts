import { isDocumentId } from '@mote/core';
import type { CatalogDatabase } from './catalog.js';

export interface Target {
  id: string;
  spaceId: string;
  actorId: string;
  revision: number;
}

export type Edit =
  | { action: 'edit'; displayName: string; note: string }
  | { action: 'archive' | 'favorite'; value: boolean };

// The audit insert claims one specific revision. All later statements in the
// same D1 batch depend on the unique operation ID, including the zero-row case.
export async function mutateDocument(
  db: CatalogDatabase,
  target: Target,
  action: string,
  allowed: readonly string[],
  assignment: string,
  values: unknown[],
  cleanup = false,
) {
  const { id, spaceId, actorId, revision } = target;
  if (!isDocumentId(id)) throw new Error('Invalid document');
  const operationId = crypto.randomUUID();
  const now = new Date().toISOString();
  const writes = [
    db
      .prepare(
        `INSERT INTO operations(operation_id,publication_id,actor_kind,actor_id,action,result,finished_at)
      SELECT ?,id,'user',?,?,?,? FROM publications
      WHERE kind='document' AND public_id=? AND space_id=? AND revision=? AND state IN (${allowed.map(() => '?').join(',')})`,
      )
      .bind(
        operationId,
        actorId,
        action,
        cleanup ? 'pending' : 'committed',
        cleanup ? null : now,
        id,
        spaceId,
        revision,
        ...allowed,
      ),
    db
      .prepare(
        `UPDATE publications SET ${assignment}, revision=revision+1, updated_at=?
      WHERE id=(SELECT publication_id FROM operations WHERE operation_id=?) AND revision=?`,
      )
      .bind(...values, now, operationId, revision),
  ];
  if (cleanup)
    writes.push(
      db
        .prepare(
          `INSERT INTO cleanup_jobs(operation_id)
    SELECT operation_id FROM operations o JOIN publications p ON p.id=o.publication_id
    WHERE o.operation_id=? AND p.state='deleting'`,
        )
        .bind(operationId),
    );
  const results = await db.batch(writes);
  if (results[0]?.meta.changes === 0) return null;
  if (results.length !== writes.length || results.some((r) => r.meta.changes !== 1))
    throw new Error('Incomplete catalog change');
  return { operationId, revision: revision + 1 };
}

export function editDocument(db: CatalogDatabase, target: Target, edit: Edit) {
  const states = ['active', 'disabled'];
  if (edit.action === 'edit')
    return mutateDocument(db, target, edit.action, states, 'display_name=?,note=?', [
      edit.displayName.trim() || null,
      edit.note || null,
    ]);
  return mutateDocument(
    db,
    target,
    edit.action,
    states,
    edit.action === 'archive' ? 'archived=?' : 'favorite=?',
    [Number(edit.value)],
  );
}
