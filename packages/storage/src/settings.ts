import { aliasHostname, isSiteDomain, siteAlias, type AliasPolicy } from '@mote/core';
import {
  accessActions,
  aliasActions,
  deadline,
  ManagementError,
  type ManagementRequest,
  type ManagementResult,
  type PublicationSettings,
} from '@mote/protocol';
import { setPublicationAccess } from './access.js';
import { checkSiteAlias, setSiteAlias } from './aliases.js';
import type { CatalogDatabase } from './catalog.js';
import type { Target } from './management.js';

export interface ManagementScope {
  shareLinks?: 'read' | 'write' | undefined;
  db: CatalogDatabase;
  spaceId: string;
  actorId: string;
  domain: string;
  sites: boolean;
  aliases: AliasPolicy;
  canEditAccess: boolean;
  canEditAliases: boolean;
}

type Row = {
  state: 'active' | 'disabled';
  revision: number;
  mode: PublicationSettings['access']['mode'];
  expiresAt: number | null;
  version: number | null;
  alias: string | null;
  hasPassword: number;
};

async function readSettings(
  scope: ManagementScope,
  request: ManagementRequest,
): Promise<PublicationSettings | null> {
  const { kind, id } = request;
  const { domain, db, spaceId } = scope;
  if (!isSiteDomain(domain) || (kind === 'site' && !scope.sites)) return null;
  // Fetch no content, management notes, password hashes, or reader credentials.
  const row = await db
    .prepare(
      `SELECT p.state,p.revision,p.access_mode AS mode,p.expires_at AS expiresAt,
 EXISTS(SELECT 1 FROM publication_passwords WHERE publication_id=p.id) AS hasPassword,
 d.version,${scope.aliases.readable ? 'a.hostname' : 'NULL'} AS alias FROM publications p
 LEFT JOIN sites s ON p.kind=s.kind AND p.public_id=s.site_id
 LEFT JOIN deployments d ON s.site_id=d.site_id AND s.current_deployment=d.deployment_id AND d.state='committed'
 ${scope.aliases.readable ? "LEFT JOIN site_aliases a ON a.site_id=s.site_id AND a.state='bound'" : ''}
 WHERE p.space_id=? AND p.kind=? AND p.public_id=? AND p.state IN ('active','disabled')
 AND (p.kind='document' OR (p.layout='managed' AND s.hostname=? AND d.version IS NOT NULL))`,
    )
    .bind(spaceId, kind, id, id + '.' + domain)
    .first<Row>();
  if (!row) return null;
  if ((row.mode === 'password') !== Boolean(row.hasPassword))
    throw new Error('Inconsistent settings');
  const actions: PublicationSettings['actions'] = [];
  if (scope.canEditAccess)
    for (const a of accessActions) {
      if (a === 'lock' && row.mode === 'password') continue;
      if (a === 'revoke' && row.mode !== 'password') continue;
      actions.push(a);
    }
  const base: PublicationSettings = {
    kind,
    id,
    state: row.state,
    revision: row.revision,
    actions,
    url: 'https://' + domain + '/' + id,
    access: {
      mode: row.mode,
      expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(),
    },
    expired: row.expiresAt !== null && Date.now() >= row.expiresAt,
  };
  if (kind === 'document') return base;
  const subdomain = row.alias === null ? null : siteAlias(row.alias.split('.')[0]);
  if (
    row.alias !== null &&
    (!subdomain || aliasHostname(subdomain, domain, scope.aliases.reserved) !== row.alias)
  )
    throw new Error('Inconsistent site alias');
  if (scope.aliases.writable && scope.canEditAliases && row.state === 'active')
    actions.push(...aliasActions);
  return {
    ...base,
    url: 'https://' + id + '.' + domain,
    version: row.version!,
    subdomain,
    ...(row.alias ? { customUrl: 'https://' + row.alias } : {}),
  };
}

// Called only with a parsed request and a verified owner scope. Every non-noop
// delegates to the same conditional D1 batches used by Admin.
export async function managePublication(
  scope: ManagementScope,
  request: ManagementRequest,
): Promise<ManagementResult> {
  const { action, kind, id } = request;
  const alias =
    action === 'check-subdomain' || action === 'set-subdomain' || action === 'remove-subdomain';
  if (action !== 'settings' && !(alias ? scope.canEditAliases : scope.canEditAccess))
    throw new ManagementError('FORBIDDEN');
  const row = await readSettings(scope, request);
  if (!row) throw new ManagementError('TARGET_UNAVAILABLE');
  if (action === 'settings') return row;
  if ('revision' in request && request.revision !== row.revision)
    throw new ManagementError('REVISION_CONFLICT');
  if (!row.actions.includes(action)) throw new ManagementError('STATE_CONFLICT');
  const { db, domain, actorId, spaceId } = scope;
  const site = { id, domain, spaceId, actorId, kind: 'site' as const, revision: row.revision };
  const name = 'subdomain' in request ? siteAlias(request.subdomain) : null;
  if ('subdomain' in request && !aliasHostname(name, domain, scope.aliases.reserved))
    throw new ManagementError('INVALID_ARGUMENT');
  if (action === 'check-subdomain') {
    const check = await checkSiteAlias(db, site, name, scope.aliases.reserved);
    if (!check) throw new ManagementError('STATE_CONFLICT');
    return {
      revision: check.revision,
      current: check.unchanged,
      available: check.available,
      subdomain: name!,
    };
  }
  let generatedPassword: string | undefined;
  if (action === 'set-subdomain' || action === 'remove-subdomain') {
    const result = await setSiteAlias(db, site, name, scope.aliases.reserved);
    if (!result) {
      const check = await checkSiteAlias(db, site, name, scope.aliases.reserved);
      if (check?.revision === row.revision && !check.available)
        throw new ManagementError('SUBDOMAIN_UNAVAILABLE');
      throw new ManagementError('REVISION_CONFLICT');
    }
    if (result.revision === row.revision) return { ...row, changed: false };
  } else {
    const target: Target =
      kind === 'site' ? site : { kind, id, spaceId, actorId, revision: row.revision };
    if (
      (action === 'remove-password' && row.access.mode === 'link') ||
      (action === 'lock' && row.access.mode === 'pending') ||
      (action === 'clear-expiry' && row.access.expiresAt === null) ||
      (action === 'expiry' &&
        request.expiresAt !== undefined &&
        deadline(request) === Date.parse(row.access.expiresAt ?? ''))
    )
      return { ...row, changed: false };
    const result = await setPublicationAccess(db, target, request);
    if (!result) throw new ManagementError('REVISION_CONFLICT');
    generatedPassword = result.generatedPassword;
  }
  // A later committed edit must never be reported as this caller's receipt.
  const committed = await readSettings(scope, request);
  if (!committed || committed.revision !== row.revision + 1)
    throw new ManagementError('RESULT_UNKNOWN');
  return { ...committed, changed: true, ...(generatedPassword ? { generatedPassword } : {}) };
}
