import { isSiteDomain, isSiteId } from '@mote/core';
import { ManagementError } from '@mote/protocol';
import { digest, randomToken } from './access.js';
import type { CatalogDatabase } from './catalog.js';
import type { DraftScope } from './drafts.js';
import { deploymentRoot } from './snapshots.js';

// Each grant belongs to a single private origin. A disabled or deleted site
// fails this lookup before any manifest or file is fetched.
const ready = `FROM site_drafts f
 JOIN deployments d ON d.site_id=f.site_id AND d.deployment_id=f.deployment_id
 JOIN sites s ON s.site_id=f.site_id
 JOIN publications p ON p.kind=s.kind AND p.public_id=s.site_id
 WHERE f.ref=? AND s.hostname=s.site_id||'.'||? AND s.current_deployment IS NOT NULL
 AND p.layout='managed' AND p.state='active' AND d.state='pending'`;
const bound = ` AND p.space_id=g.space_id AND p.access_revision=g.access_revision`;

export async function lookupDraft(scope: DraftScope, ref: string) {
  const { db, domain, spaceId } = scope;
  if (!isSiteId(ref) || !isSiteDomain(domain)) return null;
  return db
    .prepare(`SELECT f.site_id siteId,d.version ${ready} AND p.space_id=?`)
    .bind(ref, domain, spaceId)
    .first<{ siteId: string; version: number }>();
}

export async function issueDraftTicket(scope: DraftScope, ref: string) {
  const { db, spaceId, domain } = scope;
  if (!isSiteId(ref) || !isSiteDomain(domain)) throw new ManagementError('TARGET_UNAVAILABLE');
  const ticket = randomToken();
  const now = Date.now();
  const [, issued] = await db.batch([
    db
      .prepare(
        'DELETE FROM draft_grants WHERE digest IN (SELECT digest FROM draft_grants WHERE deadline<=? LIMIT 100)',
      )
      .bind(now),
    db
      .prepare(
        `INSERT INTO draft_grants(digest,ref,kind,space_id,access_revision,issued_at,deadline)
 SELECT ?,f.ref,'ticket',p.space_id,p.access_revision,?,? ${ready} AND p.space_id=?`,
      )
      .bind(await digest(ticket), now, now + 60000, ref, domain, spaceId),
  ]);
  if (issued?.meta.changes !== 1) throw new ManagementError('TARGET_UNAVAILABLE');
  return ticket;
}

function valid(domain: string, ref: string, value: string) {
  return isSiteId(ref) && isSiteDomain(domain) && /^[a-f0-9]{64}$/.test(value);
}

export async function exchangeDraftTicket(
  db: CatalogDatabase,
  domain: string,
  ref: string,
  ticket: string,
  epoch = 0,
) {
  if (!valid(domain, ref, ticket)) return null;
  const token = randomToken();
  const now = Date.now();
  // Consume and bind the session in one conditional statement, including
  // under simultaneous POSTs. Only digests ever reach the database.
  const updated = await db
    .prepare(
      `UPDATE draft_grants AS g SET digest=?,kind='session',deadline=?
 WHERE digest=? AND ref=? AND kind='ticket' AND issued_at>=? AND deadline>?
 AND EXISTS(SELECT 1 ${ready} ${bound})`,
    )
    .bind(await digest(token), now + 900000, await digest(ticket), ref, epoch, now, ref, domain)
    .run();
  return updated.meta.changes === 1 ? token : null;
}

export async function resolveDraftPreview(
  db: CatalogDatabase,
  domain: string,
  ref: string,
  token: string,
  epoch = 0,
) {
  if (!valid(domain, ref, token)) return null;
  const row = await db
    .prepare(
      `SELECT f.site_id siteId,f.deployment_id deploymentId,d.manifest_key manifestKey ${ready}
 AND EXISTS(SELECT 1 FROM draft_grants g WHERE g.digest=? AND g.ref=f.ref
 AND g.kind='session' AND g.issued_at>=? AND g.deadline>? ${bound})`,
    )
    .bind(ref, domain, await digest(token), epoch, Date.now())
    .first<{ siteId: string; deploymentId: string; manifestKey: string }>();
  if (!row || !isSiteId(row.siteId) || !isSiteId(row.deploymentId)) return null;
  const { siteId, deploymentId } = row;
  const prefix = deploymentRoot(siteId, deploymentId);
  return row.manifestKey === prefix + 'manifest.json' ? { siteId, deploymentId, prefix } : null;
}
