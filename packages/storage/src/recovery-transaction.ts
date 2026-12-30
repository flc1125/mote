import type { OperationAction } from '@mote/protocol';
import type { CatalogDatabase } from './catalog.js';
import {
  auditAction,
  matchingAudit,
  checkOperationWrite,
  RETENTION,
  type OperationLease,
} from './recovery.js';

const held = `r.digest=? AND r.executor=? AND r.action=? AND r.status='pending'
  AND r.lease_until>CAST(unixepoch('subsec')*1000 AS INTEGER)`;

// A zero-row UPDATE succeeds in SQLite. Check the resulting state inside
// the same batch, using the digest NOT NULL constraint to abort on mismatch.
// A collision or revision conflict with no business write remains a no-op.
export function bindOperation(
  db: CatalogDatabase,
  lease: OperationLease | undefined,
  action: OperationAction,
  auditId: string,
  version?: number,
) {
  if (!lease) return [];
  checkOperationWrite(lease);
  const create = action === 'create-document' || action === 'create-site';
  const promote = action === 'promote-draft';
  return [
    db
      .prepare(
        `UPDATE publication_requests AS r SET audit_id=o.operation_id,publication_id=p.id,
      expected_revision=COALESCE(o.expected_revision,1),version=?
      FROM operations o JOIN publications p ON p.id=o.publication_id
      LEFT JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
      WHERE ${held} AND r.audit_id IS NULL AND o.operation_id=? AND o.action=${auditAction} AND o.result=?
      AND p.space_id=? AND p.layout='managed' AND p.kind=? AND p.state=?
      AND p.revision=COALESCE(o.expected_revision,1)+?
      AND (p.kind='document' OR s.hostname=p.public_id||'.'||?)
      ${create ? 'AND p.creation_op=o.operation_id' : ''}
      ${
        action === 'create-site'
          ? `AND EXISTS(SELECT 1 FROM deployments d WHERE d.site_id=s.site_id
        AND d.deployment_id=o.next_version AND d.version=1 AND d.state='pending')`
          : ''
      }`,
      )
      .bind(
        version ?? null,
        lease.key,
        lease.executor,
        action,
        auditId,
        promote ? 'committed' : 'pending',
        lease.spaceId,
        action === 'create-document' ? 'document' : 'site',
        create ? 'pending' : 'active',
        Number(promote),
        lease.domain,
      ),
    db
      .prepare(
        `INSERT INTO publication_requests(digest) SELECT NULL
      WHERE EXISTS(SELECT 1 FROM ${create ? 'publications WHERE creation_op' : 'operations WHERE operation_id'}=?)
      AND NOT EXISTS(SELECT 1 FROM publication_requests r WHERE ${held} AND r.audit_id=?)`,
      )
      .bind(auditId, lease.key, lease.executor, action, auditId),
  ];
}

// Fence the executor before any business changes, then capture the original
// access and version from those same writes. A promotion creates its audit
// in this transaction, whereas the other actions already reserved one.
export async function commitOperation(
  db: CatalogDatabase,
  lease: OperationLease | undefined,
  action: OperationAction,
  auditId: string,
  writes: Parameters<CatalogDatabase['batch']>[0],
  options: { generated?: boolean; version?: number } = {},
) {
  if (!lease) return db.batch(writes);
  checkOperationWrite(lease);
  const now = Date.now();
  const create = action === 'create-document' || action === 'create-site';
  const save = action === 'save-draft';
  const promote = action === 'promote-draft';
  const access = create || promote;
  const claim = promote
    ? 'r.audit_id IS NULL'
    : `r.audit_id=? AND EXISTS(SELECT 1 FROM operations o WHERE ${matchingAudit} AND o.result='pending')`;
  const statements = [
    db
      .prepare(
        `INSERT INTO publication_requests(digest) SELECT NULL
      WHERE NOT EXISTS(SELECT 1 FROM publication_requests r WHERE ${held} AND ${claim})`,
      )
      .bind(lease.key, lease.executor, action, ...(promote ? [] : [auditId])),
    ...writes,
    ...(promote ? bindOperation(db, lease, action, auditId, options.version) : []),
    db
      .prepare(
        `UPDATE publication_requests AS r SET status='committed',executor=NULL,
      finished_at=?,retain_until=?,generated=?,
      access_mode=${access ? 'p.access_mode' : 'NULL'},expires_at=${access ? 'p.expires_at' : 'NULL'},
      base_version=${save ? 'f.base_version' : 'NULL'}
      FROM operations o JOIN publications p ON o.publication_id=p.id
      LEFT JOIN sites s ON s.site_id=p.public_id AND p.kind=s.kind
      LEFT JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=o.next_version
      LEFT JOIN site_drafts f ON f.site_id=d.site_id AND f.deployment_id=d.deployment_id
      WHERE ${held} AND r.audit_id=? AND ${matchingAudit} AND o.result='committed'
      AND p.state='active' AND p.space_id=? AND p.layout='managed'
      AND p.revision=r.expected_revision+1
      AND (p.kind='document' OR (s.hostname=p.public_id||'.'||? AND d.version=r.version AND
        ${
          save
            ? `d.state='pending' AND f.base_deployment=s.current_deployment AND f.base_live_generation=s.live_generation`
            : `d.state='committed' AND d.deployment_id=s.current_deployment AND f.ref IS NULL`
        }))`,
      )
      .bind(
        now,
        now + RETENTION,
        Number(!!options.generated),
        lease.key,
        lease.executor,
        action,
        auditId,
        lease.spaceId,
        lease.domain,
      ),
    db
      .prepare(
        `INSERT INTO publication_requests(digest) SELECT NULL
      WHERE ${create ? '' : "EXISTS(SELECT 1 FROM operations WHERE operation_id=? AND result='committed') AND"}
      NOT EXISTS(SELECT 1 FROM publication_requests WHERE digest=? AND audit_id=? AND status='committed')`,
      )
      .bind(...(create ? [] : [auditId]), lease.key, auditId),
  ];
  const results = await db.batch(statements);
  if (results.length !== statements.length) throw new Error('Incomplete publication batch');
  return results.slice(1, 1 + writes.length);
}

// A lost acknowledgement can be recovered inline only while the original
// response is still accurate. Any later edit, including an alias rename,
// changes the revision. Leave those outcomes to the explicit status query.
export async function committedOperation(
  db: CatalogDatabase,
  lease: OperationLease,
  auditId: string,
) {
  const row = await db
    .prepare(
      `SELECT r.status,r.audit_id,EXISTS(
        SELECT 1 FROM operations o JOIN publications p ON p.id=o.publication_id
        JOIN sites s ON s.site_id=p.public_id AND s.kind=p.kind
        JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=o.next_version
        WHERE ${matchingAudit} AND o.result='committed' AND p.layout='managed' AND p.space_id=?
          AND p.revision=r.expected_revision+1 AND p.state='active'
          AND s.hostname=p.public_id||'.'||? AND d.version=r.version
          AND ((r.action='save-draft' AND d.state='pending' AND EXISTS(
            SELECT 1 FROM site_drafts f WHERE f.site_id=s.site_id AND f.deployment_id=d.deployment_id
              AND f.base_deployment=s.current_deployment AND f.base_live_generation=s.live_generation))
            OR (r.action IN ('create-site','deploy-site') AND s.current_deployment=d.deployment_id
              AND d.state='committed' AND (p.expires_at IS NULL OR p.expires_at>?)))
      ) deliverable FROM publication_requests r WHERE r.digest=?
        AND (r.status='pending' OR r.retain_until>?)`,
    )
    .bind(lease.spaceId, lease.domain, Date.now(), lease.key, Date.now())
    .first<{ status: string; audit_id: string; deliverable: number }>();
  if (row?.audit_id === auditId) {
    if (row.status === 'pending') return false;
    if (row.status === 'committed' && row.deliverable) return true;
  }
  throw new Error('Publication receipt no longer confirmed');
}
