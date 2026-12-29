import { isSiteDomain } from '@mote/core';
import {
  ManagementError,
  deadline,
  shareLinkRequest,
  type ShareLinkRequest,
  type ShareLinkResult,
} from '@mote/protocol';
import { digest, randomToken } from './access.js';
import { mutatePublication, type Target } from './management.js';
import { assertShare, effectiveEnd, shareUrl, sqlNow, utc } from './share-policy.js';
import type { ManagementScope } from './settings.js';

interface ShareRow {
  revision: number;
  enabled: number;
  end: number | null;
  issued: number | null;
  custom: number | null;
  revoked: number;
}
async function read(scope: ManagementScope, input: ShareLinkRequest) {
  const { kind, id } = input;
  const { db, domain, spaceId } = scope;
  const row = await db
    .prepare(
      `SELECT p.revision,p.expires_at AS end,
 p.state='active' AND p.access_mode='password' AND EXISTS(SELECT 1 FROM publication_passwords WHERE publication_id=p.id) AS enabled,
 l.issued_at AS issued,l.expires_at AS custom,l.digest IS NULL OR l.revision<>p.access_revision AS revoked
 FROM publications p LEFT JOIN publication_share_links l ON l.publication_id=p.id
 WHERE p.kind=? AND p.public_id=? AND p.space_id=? AND p.state IN ('active','disabled')
 AND (l.publication_id IS NULL OR l.domain=?)
 AND (p.kind='document' OR EXISTS(SELECT 1 FROM sites s JOIN deployments d ON d.site_id=s.site_id
 AND d.deployment_id=s.current_deployment AND d.state='committed' WHERE s.site_id=p.public_id AND s.hostname=?))`,
    )
    .bind(kind, id, spaceId, domain, id + '.' + domain)
    .first<ShareRow>();
  if (!row) throw new ManagementError('TARGET_UNAVAILABLE');
  const now = Date.now();
  const end = effectiveEnd(row.end, row.custom);
  const status =
    row.issued === null
      ? 'none'
      : row.revoked || !row.enabled
        ? 'revoked'
        : end !== null && end <= now
          ? 'expired'
          : 'active';
  const actions: ShareLinkResult['actions'] = [];
  if (scope.canEditAccess && row.enabled && (row.end === null || row.end > now)) {
    if (scope.shareLinks === 'write')
      actions.push(status === 'active' ? 'rotate-share-link' : 'create-share-link');
    if (status === 'active') actions.push('revoke-share-link');
  }
  const result: ShareLinkResult = {
    kind,
    id,
    status,
    revision: row.revision,
    actions,
    issuedAt: utc(row.issued),
    followsPublication: row.custom === null,
    independentExpiresAt: utc(row.custom),
    expiresAt: row.issued === null ? null : utc(end),
  };
  return { result, publicationEnd: row.end, custom: row.custom };
}

export async function manageShareLink(
  scope: ManagementScope,
  input: ShareLinkRequest,
): Promise<ShareLinkResult> {
  if (!shareLinkRequest.safeParse(input).success) throw new ManagementError('INVALID_ARGUMENT');
  const { kind, id, action } = input;
  const { db, domain, actorId, spaceId } = scope;
  if (
    !isSiteDomain(domain) ||
    !scope.shareLinks ||
    (kind === 'site' && !scope.sites) ||
    (action !== 'share-link-status' &&
      (!scope.canEditAccess || (scope.shareLinks !== 'write' && action !== 'revoke-share-link')))
  )
    throw new ManagementError('FORBIDDEN');
  const before = await read(scope, input);
  if (input.action === 'share-link-status') return before.result;
  const { revision } = input;
  if (revision !== before.result.revision) throw new ManagementError('REVISION_CONFLICT');
  if (!before.result.actions.includes(input.action)) throw new ManagementError('STATE_CONFLICT');
  const rotate = input.action === 'rotate-share-link';
  const issue = input.action !== 'revoke-share-link';
  const issued = Date.now();
  const requested = issue ? deadline(input, issued) : null;
  if (requested !== null && before.publicationEnd !== null && requested > before.publicationEnd)
    throw new ManagementError('INVALID_ARGUMENT');
  const end = requested ?? (rotate ? before.custom : null);
  const secret = issue ? randomToken() : null;
  const hash = secret ? await digest(secret) : null;
  const target: Target = {
    ...(kind === 'site' ? { kind, domain } : { kind }),
    actorId,
    spaceId,
    id,
    revision,
  };
  const updated = await mutatePublication(
    db,
    target,
    action,
    ['active'],
    '',
    [],
    undefined,
    (op) => {
      const pub = '(SELECT publication_id FROM operations WHERE operation_id=?)';
      const writes = ['share_reader_sessions', 'share_reader_tickets'].map((table) =>
        db.prepare(`DELETE FROM ${table} WHERE publication_id=${pub}`).bind(op),
      );
      if (hash) {
        writes.push(
          db
            .prepare(
              `INSERT INTO publication_share_links(publication_id,domain,digest,generation,revision,issued_at,expires_at)
     SELECT id,?,?,revision,access_revision,?,? FROM publications WHERE id=${pub}
       AND (?=0 OR EXISTS(SELECT 1 FROM publication_share_links WHERE publication_id=publications.id AND digest IS NOT NULL AND (expires_at IS NULL OR expires_at>${sqlNow})))
     ON CONFLICT(publication_id) DO UPDATE SET digest=excluded.digest,generation=excluded.generation,
     revision=excluded.revision,issued_at=excluded.issued_at,expires_at=excluded.expires_at`,
            )
            .bind(domain, hash, issued, end, op, Number(rotate)),
          assertShare(db, op, hash),
        );
      } else {
        writes.push(
          db
            .prepare('UPDATE publication_share_links SET digest=NULL WHERE publication_id=' + pub)
            .bind(op),
          db
            .prepare(
              `UPDATE operations SET result=NULL WHERE operation_id=? AND NOT EXISTS
     (SELECT 1 FROM publication_share_links WHERE publication_id=operations.publication_id AND digest IS NULL)`,
            )
            .bind(op),
        );
      }
      return writes;
    },
  );
  if (!updated) throw new ManagementError('REVISION_CONFLICT');
  const after = (await read(scope, input)).result;
  if (after.revision !== updated.revision || after.status !== (issue ? 'active' : 'revoked'))
    throw new ManagementError('RESULT_UNKNOWN');
  return { ...after, changed: true, ...(secret ? { shareUrl: shareUrl(domain, secret) } : {}) };
}
