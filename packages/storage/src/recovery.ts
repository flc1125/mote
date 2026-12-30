import type { AliasPolicy } from '@mote/core';
import {
  ErrorCode,
  managementErrors,
  operationIdSchema,
  type OperationAction,
} from '@mote/protocol';
import { DAY, digest } from './access.js';
import type { CatalogDatabase } from './catalog.js';
import { documentTableQuery } from './document-roots.js';

export interface RecoveryScope {
  db: CatalogDatabase;
  domain: string;
  spaceId: string;
  subject: string;
  canManageDrafts: boolean;
  canManageDocuments?: boolean;
  canReadSettings?: boolean;
  canReadSiteSettings?: boolean;
  aliases: AliasPolicy;
}

export interface OperationLease {
  readonly key: string;
  readonly executor: string;
  readonly until: number;
  readonly domain: string;
  readonly spaceId: string;
}

export class OperationReused extends Error {}
export class OperationLimited extends Error {}

export const LEASE = 15 * 60_000;
export const RETENTION = 30 * DAY;
export const DRAIN = 15 * 60_000;

async function identity(scope: RecoveryScope) {
  const { domain, spaceId, subject } = scope;
  const [owner, space] = await Promise.all([
    digest(JSON.stringify([domain, spaceId, subject])),
    digest(JSON.stringify([domain, spaceId])),
  ]);
  return { owner, space };
}

export async function operationKeys(scope: RecoveryScope, operationId: string) {
  operationIdSchema.parse(operationId);
  return {
    ...(await identity(scope)),
    key: await digest(JSON.stringify([scope.domain, operationId])),
  };
}

export async function reserveOperation(
  scope: RecoveryScope,
  operationId: string,
  action: OperationAction,
): Promise<OperationLease> {
  const { db, domain, spaceId } = scope;
  if ((action === 'update-document' || action === 'rollback-document') && !scope.canManageDocuments)
    throw new Error('Document management unavailable');
  if ((action === 'save-draft' || action === 'promote-draft') && !scope.canManageDrafts)
    throw new Error('Draft management unavailable');
  const { owner, space, key } = await operationKeys(scope, operationId);
  const executor = crypto.randomUUID();
  const now = Date.now();
  const until = now + LEASE;
  const since = now - 3_600_000;
  // Admission and allocation share one SQLite write. No client can win the
  // last available slot by racing a count performed outside this statement.
  const claim = await db
    .prepare(
      `INSERT INTO publication_requests
    (digest,subject_digest,space_digest,action,status,executor,lease_until)
    SELECT ?,?,?,?,'pending',?,?
    WHERE (SELECT count(*) FROM publication_requests WHERE subject_digest=? AND status='pending')<8
    AND (SELECT count(*) FROM publication_requests WHERE space_digest=? AND status='pending')<64
    AND (SELECT count(*) FROM publication_requests WHERE subject_digest=? AND status='failed' AND finished_at>?)<30
    AND (SELECT count(*) FROM publication_requests WHERE space_digest=? AND status='failed' AND finished_at>?)<300
    ON CONFLICT(digest) DO NOTHING`,
    )
    .bind(key, owner, space, action, executor, until, owner, space, owner, since, space, since)
    .run();
  if (claim.meta.changes !== 1) {
    if (await db.prepare('SELECT 1 FROM publication_requests WHERE digest=?').bind(key).first())
      throw new OperationReused();
    throw new OperationLimited();
  }
  return { key, executor, until, domain, spaceId };
}

// Each upload checks its deadline before starting another R2 put. D1 also
// fences reservations and commits against its own clock and current executor.
export function checkOperationWrite(operation?: Pick<OperationLease, 'until'>) {
  if (operation && Date.now() >= operation.until) throw new Error('Publication lease expired');
}

export async function limitAndCheckDocumentTable(
  db: CatalogDatabase,
  owner: string,
  space: string,
) {
  const now = Date.now();
  const limit = (scope: string, max: number) =>
    db
      .prepare(
        `INSERT INTO publication_limits(scope,attempts,reset_at) VALUES(?,1,?)
    ON CONFLICT(scope) DO UPDATE SET
      attempts=CASE WHEN reset_at<=? THEN 1 ELSE attempts+1 END,
      reset_at=CASE WHEN reset_at<=? THEN excluded.reset_at ELSE reset_at END
    WHERE reset_at<=? OR attempts<?`,
      )
      .bind(scope, now + 60_000, now, now, now, max);
  // Reuse the rate-limit round trip. Never cache a pre-migration result.
  const [user, workspace, table] = await db.batch([
    limit(owner, 60),
    limit(space, 600),
    documentTableQuery(db),
  ]);
  if (user?.meta.changes !== 1 || workspace?.meta.changes !== 1) throw new OperationLimited();
  if (!table?.results) throw new Error('Document version schema unavailable');
  return table.results.length > 0;
}

export const auditAction = `CASE r.action
    WHEN 'create-document' THEN 'publish' WHEN 'create-site' THEN 'publish'
    WHEN 'deploy-site' THEN 'deploy' ELSE r.action END`;
export const matchingAudit = `o.operation_id=r.audit_id AND o.publication_id=r.publication_id
  AND COALESCE(o.expected_revision,1)=r.expected_revision AND o.action=${auditAction}`;

// The audit is authoritative only together with the matching object. A
// missing or inconsistent bound row stays fenced for manual reconciliation.
export const unpublished = `
  o.result IN ('pending','failed') AND (
    (o.action='update-document' AND p.kind='document' AND o.next_version=o.operation_id AND o.expected_revision<=p.revision)
    OR (p.layout='managed' AND (
    (o.action='publish' AND p.creation_op=o.operation_id AND p.state='pending' AND p.revision=1
      AND ((p.kind='document' AND o.next_version IS NULL)
        OR (p.kind='site' AND s.current_deployment IS NULL AND d.state='pending' AND d.version=1)))
    OR (o.action IN ('deploy','save-draft') AND p.kind='site' AND o.next_version IS NOT NULL
      AND d.deployment_id IS NULL AND s.site_id IS NOT NULL)
  )))`;

export function terminateOperation(
  db: CatalogDatabase,
  key: string,
  now: number,
  code: string,
  caller?: { executor: string; owner: string; space: string },
) {
  return [
    db
      .prepare(
        `UPDATE publication_requests AS r SET status='failed',executor=NULL,error_code=?,finished_at=?,retain_until=?
      WHERE digest=? AND status='pending'
      AND ${caller ? 'executor=? AND subject_digest=? AND space_digest=?' : 'executor IS NULL'}
      AND (audit_id IS NULL OR EXISTS(
        SELECT 1 FROM operations o JOIN publications p ON p.id=o.publication_id
        LEFT JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
        LEFT JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=o.next_version
        WHERE ${matchingAudit}
        AND ${unpublished}))`,
      )
      .bind(
        code,
        now,
        now + RETENTION,
        key,
        ...(caller ? [caller.executor, caller.owner, caller.space] : []),
      ),
    db
      .prepare(
        `INSERT INTO publication_cleanup(audit_id,ready_at)
      SELECT audit_id,MAX(lease_until,finished_at)+? FROM publication_requests
      WHERE digest=? AND status='failed' AND audit_id IS NOT NULL AND finished_at=?
      ON CONFLICT(audit_id) DO NOTHING`,
      )
      .bind(DRAIN, key, now),
    db
      .prepare(
        `INSERT INTO publication_requests(digest) SELECT NULL
      WHERE EXISTS(SELECT 1 FROM publication_requests r WHERE r.digest=? AND r.status='failed'
        AND r.audit_id IS NOT NULL AND r.finished_at=?
        AND NOT EXISTS(SELECT 1 FROM publication_cleanup c WHERE c.audit_id=r.audit_id))`,
      )
      .bind(key, now),
  ];
}

export async function failOperation(
  scope: RecoveryScope,
  lease: OperationLease,
  code: string,
): Promise<boolean> {
  const { db } = scope;
  const { owner, space } = await identity(scope);
  const safeCode =
    Object.hasOwn(managementErrors, code) || Object.values<string>(ErrorCode).includes(code)
      ? code
      : 'PUBLISH_REJECTED';
  const [transition] = await db.batch(
    terminateOperation(db, lease.key, Date.now(), safeCode, {
      executor: lease.executor,
      owner,
      space,
    }),
  );
  return transition?.meta.changes === 1;
}
