import { activation, type PreparedAccess } from './access.js';
import {
  documentTombstone,
  hasPublicationRequests,
  type CatalogDatabase,
  type Layout,
} from './catalog.js';
import type { OperationLease } from './recovery.js';
import { bindOperation, commitOperation } from './recovery-transaction.js';

export function documentRoot(layout: Layout, id: string): string {
  return layout === 'managed' ? `managed/documents/${id}` : `documents/${id}`;
}

export interface DocumentMetadata {
  id: string;
  title: string;
  filename: string;
  bytes: number;
  createdAt: string;
}

export interface PublicationActor {
  spaceId: string;
  actorId: string;
  actorKind: 'token' | 'user' | 'service';
}

export async function reserveDocument(
  db: CatalogDatabase,
  operationId: string,
  actor: PublicationActor,
  source: 'rest' | 'mcp-http',
  doc: DocumentMetadata,
  operation?: OperationLease,
): Promise<boolean> {
  // Bind the audit entry to this reservation only. A collision never touches the previous row.
  const [reservation, audit] = await db.batch([
    db
      .prepare(
        `INSERT INTO publications
      (kind, public_id, space_id, actor_id, creation_op, source, layout, state, title, filename, bytes, created_at, updated_at)
      SELECT 'document', ?, ?, ?, ?, ?, 'managed', 'pending', ?, ?, ?, ?, ?
      WHERE NOT EXISTS(SELECT 1 FROM publications WHERE kind='document' AND public_id=?)
      ON CONFLICT(kind, public_id) DO NOTHING`,
      )
      .bind(
        doc.id,
        actor.spaceId,
        actor.actorId,
        operationId,
        source,
        doc.title,
        doc.filename,
        doc.bytes,
        doc.createdAt,
        doc.createdAt,
        await documentTombstone(doc.id),
      ),
    db
      .prepare(
        `INSERT INTO operations (operation_id, publication_id, actor_kind, actor_id, action, result)
      SELECT creation_op, id, ?, actor_id, 'publish', 'pending' FROM publications
      WHERE creation_op = ? AND kind = 'document' AND public_id = ? AND state = 'pending'`,
      )
      .bind(actor.actorKind, operationId, doc.id),
    ...bindOperation(db, operation, 'create-document', operationId),
  ]);
  if (reservation?.meta.changes === 0 && audit?.meta.changes === 0) return false;
  if (reservation?.meta.changes !== 1 || audit?.meta.changes !== 1)
    throw new Error('Reservation failed');
  return true;
}

export async function activateDocument(
  db: CatalogDatabase,
  operationId: string,
  spaceId: string,
  access?: PreparedAccess,
  operation?: OperationLease,
) {
  const { writes, receipt } = activation(db, operationId, access);
  // Activation is independently callable. A missing lease must never turn a
  // tracked reservation into an ordinary publish, even after it was fenced.
  if (!operation && (await hasPublicationRequests(db))) {
    writes.push(
      db
        .prepare(
          `INSERT INTO publication_requests(digest) SELECT NULL
      WHERE EXISTS(SELECT 1 FROM publication_requests WHERE audit_id=?)
      OR EXISTS(SELECT 1 FROM publication_cleanup WHERE audit_id=?)`,
        )
        .bind(operationId, operationId),
    );
  }
  // Make visibility the final step. An ignored audit update cannot expose a bundle.
  const statements = [
    db
      .prepare(
        `UPDATE operations SET result = 'committed', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE operation_id = ? AND result = 'pending'
      AND publication_id IN (SELECT id FROM publications WHERE creation_op = ? AND space_id = ? AND state = 'pending' AND revision = 1)`,
      )
      .bind(operationId, operationId, spaceId),
    db
      .prepare(
        `UPDATE publications SET state = 'active', revision = revision + 1
      WHERE creation_op = ? AND space_id = ? AND state = 'pending' AND revision = 1
      AND id IN (SELECT publication_id FROM operations WHERE operation_id = ? AND result = 'committed')`,
      )
      .bind(operationId, spaceId, operationId),
    ...writes,
  ];
  const [audit, publication] = await commitOperation(
    db,
    operation,
    'create-document',
    operationId,
    statements,
    { generated: !!access?.generated },
  );
  if (publication?.meta.changes !== 1 || audit?.meta.changes !== 1)
    throw new Error('Commit failed');
  return receipt;
}

/** An acknowledgement can be lost after the D1 transaction commits. Never repeat writes. */
export async function isCommitted(
  db: CatalogDatabase,
  operationId: string,
  spaceId: string,
  id: string,
) {
  const row = await db
    .prepare(
      `SELECT 1 FROM operations o JOIN publications p ON o.publication_id = p.id
    WHERE o.operation_id = ? AND o.result = 'committed' AND p.state = 'active'
    AND p.space_id = ? AND p.kind = 'document' AND p.public_id = ?`,
    )
    .bind(operationId, spaceId, id)
    .first();
  return row !== null;
}
