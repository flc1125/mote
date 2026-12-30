import { aliasHostname, isDocumentId, isSiteId } from '@mote/core';
import type {
  OperationAction,
  OperationCurrent,
  OperationReceipt,
  OperationStatus,
} from '@mote/protocol';
import { previewUrl } from './draft-save.js';
import {
  limitAndCheckDocumentTable,
  matchingAudit,
  operationKeys,
  type RecoveryScope,
} from './recovery.js';

type Access = NonNullable<OperationReceipt['access']>;
interface RequestRow {
  action: OperationAction;
  status: 'pending' | 'failed' | 'committed';
  error_code: string;
  publication_id: number | null;
  expected_revision: number;
  version: number;
  base_version: number;
  access_mode: Access['mode'] | null;
  expires_at: number | null;
  generated: number;
  public_id: string;
  state: 'active' | 'disabled' | 'deleting' | 'deleted';
  mode: Access['mode'];
  expires: number | null;
  hasPassword: number;
  hostname: string;
  deploymentId: string;
  deploymentState: string;
  alias: string | null;
  liveVersion: number;
  ref: string | null;
}

function access(mode: Access['mode'], end: number | null) {
  return { mode, expiresAt: end === null ? null : new Date(end).toISOString() };
}

export async function operationStatus(
  scope: RecoveryScope,
  operationId: string,
): Promise<OperationStatus> {
  const { db, domain, spaceId, aliases } = scope;
  const { owner, space, key } = await operationKeys(scope, operationId);
  const documents = await limitAndCheckDocumentTable(db, owner, space);
  // Read the receipt, pointer, draft and access in a single consistent view.
  // Scope and retention also apply to the pending and unavailable branches.
  const row = await db
    .prepare(
      `SELECT r.action,r.status,r.error_code,r.publication_id,r.expected_revision,
    r.version,r.base_version,r.access_mode,r.expires_at,r.generated,
    p.public_id,p.state,p.access_mode mode,p.expires_at expires,
    EXISTS(SELECT 1 FROM publication_passwords c WHERE c.publication_id=p.id) hasPassword,
    s.hostname,d.deployment_id deploymentId,
    ${documents ? "CASE WHEN p.kind='document' AND p.document_max IS NOT NULL THEN COALESCE(v.state,'deleted') ELSE d.state END" : 'd.state'} deploymentState,
    a.hostname alias,${documents ? 'COALESCE(p.document_version,live.version)' : 'live.version'} liveVersion,f.ref
    FROM publication_requests r
    LEFT JOIN operations o ON ${matchingAudit} AND o.result='committed'
    LEFT JOIN publications p ON p.id=o.publication_id AND p.space_id=? AND (p.layout='managed' OR (p.kind='document' AND r.action IN ('update-document','rollback-document')))
    ${documents ? "LEFT JOIN document_versions v ON v.publication_id=p.id AND v.version=CASE WHEN r.action='create-document' THEN 1 ELSE r.version END" : ''}
    LEFT JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
    LEFT JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=o.next_version AND d.version=r.version
    LEFT JOIN deployments live ON live.site_id=s.site_id AND live.deployment_id=s.current_deployment AND live.state='committed'
    LEFT JOIN site_drafts f ON f.site_id=d.site_id AND f.deployment_id=d.deployment_id
    LEFT JOIN site_aliases a ON a.site_id=s.site_id AND a.state='bound'
    WHERE r.digest=? AND r.subject_digest=? AND r.space_digest=?
    AND (? OR r.action NOT IN ('update-document','rollback-document'))
    AND (r.status='pending' OR r.retain_until>?)
    AND (? OR r.action NOT IN ('save-draft','promote-draft'))`,
    )
    .bind(
      spaceId,
      key,
      owner,
      space,
      Number(!!scope.canManageDocuments),
      Date.now(),
      Number(scope.canManageDrafts),
    )
    .first<RequestRow>();
  const unknown = { operationId, status: 'unknown' } as const;
  if (!row) return unknown;
  const { status, action } = row;
  if (status === 'pending') return { operationId, action, status, retryAfterSeconds: 5 };
  if (status === 'failed') return { operationId, action, status, error: { code: row.error_code } };
  const { state, public_id: id, deploymentState, deploymentId, version, liveVersion } = row;
  if (
    row.publication_id === null ||
    state === 'deleting' ||
    state === 'deleted' ||
    deploymentState === 'deleting' ||
    deploymentState === 'deleted'
  )
    return { operationId, action, status, receiptAvailable: false };
  if (state !== 'active' && state !== 'disabled') return unknown;
  const expired = row.expires !== null && row.expires <= Date.now();
  const consistent = (row.mode === 'password') === Boolean(row.hasPassword);
  const available = state === 'active' && !expired && consistent;
  const current: OperationCurrent = {};
  const canReadSettings = scope.canReadSettings ?? scope.canManageDrafts;
  if (
    action.endsWith('-document') ? canReadSettings : (scope.canReadSiteSettings ?? canReadSettings)
  ) {
    current.state = state;
    current.expired = expired;
    if (consistent) current.access = access(row.mode, row.expires);
  }
  const receipt: OperationReceipt = {};
  if (row.access_mode) receipt.access = access(row.access_mode, row.expires_at);
  if (row.generated) receipt.generatedPasswordLost = true;
  if (
    action === 'create-document' ||
    action === 'update-document' ||
    action === 'rollback-document'
  ) {
    if (!isDocumentId(id)) return unknown;
    if (action !== 'create-document') {
      if (!liveVersion || deploymentState !== 'committed') return unknown;
      receipt.version = version;
      receipt.previousVersion = row.base_version;
      receipt.revision = row.expected_revision + 1;
      current.liveVersion = liveVersion;
      current.isCurrent = version === liveVersion;
    }
    receipt.id = id;
    receipt.url = 'https://' + domain + '/' + id;
  } else {
    if (
      !isSiteId(id) ||
      !isSiteId(deploymentId) ||
      row.hostname !== id + '.' + domain ||
      !liveVersion
    )
      return unknown;
    receipt.siteId = id;
    receipt.deploymentId = deploymentId;
    receipt.version = version;
    current.liveVersion = liveVersion;
    current.isCurrent = version === liveVersion;
    if (action === 'save-draft') {
      receipt.revision = row.expected_revision + 1;
      receipt.baseVersion = receipt.liveVersion = row.base_version;
      if (deploymentState === 'pending' && isSiteId(row.ref)) {
        current.draft = 'saved';
        // Owner review is independent of the public link deadline.
        if (state === 'active' && consistent) current.previewUrl = previewUrl(domain, row.ref);
      } else if (deploymentState === 'committed') current.draft = 'promoted';
      else return unknown;
    } else {
      if (deploymentState !== 'committed') return unknown;
      receipt.url = 'https://' + row.hostname;
      if (action === 'promote-draft') receipt.revision = row.expected_revision + 1;
      if (
        available &&
        aliases.readable &&
        row.alias &&
        aliasHostname(row.alias.split('.')[0], domain, aliases.reserved) === row.alias
      )
        current.customUrl = 'https://' + row.alias;
    }
  }
  return {
    operationId,
    action,
    status,
    receipt,
    ...(Object.keys(current).length ? { current } : {}),
  };
}
