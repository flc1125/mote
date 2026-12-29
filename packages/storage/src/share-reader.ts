import { aliasHostname, isSiteId, isDocumentId, type AliasPolicy } from '@mote/core';
import { DAY, digest } from './access.js';
import type { CatalogDatabase } from './catalog.js';
import { sqlNow } from './share-policy.js';

// All paths (including a resource hit or a ticket already in flight) require
// the live password policy AND the independent, current link generation.
const live = `p.state='active' AND p.access_mode='password'
 AND p.access_revision=l.revision AND l.digest IS NOT NULL
 AND (p.expires_at IS NULL OR p.expires_at>${sqlNow})
 AND (l.expires_at IS NULL OR l.expires_at>${sqlNow})
 AND EXISTS(SELECT 1 FROM publication_passwords k WHERE k.publication_id=p.id)`;
const active = `JOIN publications p ON p.id=l.publication_id`;
const activeGrant = `JOIN publication_share_links l ON l.publication_id=g.publication_id AND g.generation=l.generation AND g.revision=l.revision
 ${active} WHERE ${live} AND g.deadline>${sqlNow}`;
// Only a committed *current* Site, never a preview or a draft. Used both
// when preparing the ticket and at the instant of consumption.
const liveSite = `p.kind='site' AND EXISTS(
 SELECT 1 FROM sites s JOIN deployments d ON d.site_id=s.site_id AND s.current_deployment=d.deployment_id AND d.state='committed'
 LEFT JOIN site_aliases a ON a.site_id=s.site_id AND a.state='bound'
 WHERE s.site_id=p.public_id AND s.hostname=p.public_id||'.'||l.domain AND (s.hostname=? OR a.hostname=?))`;

export async function redeemShare(
  db: CatalogDatabase,
  domain: string,
  aliases: AliasPolicy,
  secret: string,
  browserHash: string,
) {
  const hash = await digest(secret);
  const from = `FROM publication_share_links l ${active}
 LEFT JOIN sites s ON p.kind='site' AND s.site_id=p.public_id
 LEFT JOIN deployments d ON d.site_id=s.site_id AND d.deployment_id=s.current_deployment AND d.state='committed'
 LEFT JOIN site_aliases a ON s.site_id=a.site_id AND a.state='bound'
 WHERE l.digest=? AND l.domain=? AND ${live} AND (p.kind='document' OR d.deployment_id IS NOT NULL)`;
  const lookup = () =>
    db
      .prepare(
        `SELECT p.id,p.kind,p.public_id,l.generation,l.revision,s.hostname,a.hostname AS alias ${from}`,
      )
      .bind(hash, domain)
      .first<{
        id: number;
        kind: string;
        public_id: string;
        generation: number;
        revision: number;
        hostname: string | null;
        alias: string | null;
      }>();
  const initial = await lookup();
  if (!initial) return null;
  // A rename or detach can race the lookup. Retry once with the new hosts,
  // keeping the original link generation and access revision pinned.
  for (let attempt = 0; attempt < 2; attempt++) {
    const row = attempt === 0 ? initial : await lookup();
    if (!row) return null;
    let destination: string;
    if (row.kind === 'document') {
      if (!isDocumentId(row.public_id)) return null;
      destination = 'https://' + domain + '/' + row.public_id;
    } else {
      if (!isSiteId(row.public_id) || row.hostname !== row.public_id + '.' + domain) return null;
      const useAlias = aliases.readable && row.alias !== null;
      if (
        useAlias &&
        aliasHostname(row.alias!.split('.')[0], domain, aliases.reserved) !== row.alias
      )
        return null;
      destination = 'https://' + (useAlias ? row.alias : row.hostname) + '/';
    }
    const write =
      db.prepare(`INSERT OR REPLACE INTO share_reader_sessions(publication_id,digest,host,revision,generation,verified_at,deadline)
 SELECT p.id,?,l.domain,l.revision,l.generation,?,min(?,
 coalesce(p.expires_at,?),coalesce(l.expires_at,?))
 ${from} AND l.publication_id=? AND l.generation=? AND l.revision=? AND p.kind=? AND p.public_id=?
 AND s.hostname COLLATE BINARY IS ? AND a.hostname COLLATE BINARY IS ?`);
    const verifiedAt = Date.now();
    const cap = verifiedAt + DAY;
    const result = await write
      .bind(
        browserHash,
        verifiedAt,
        cap,
        cap,
        cap,
        hash,
        domain,
        initial.id,
        initial.generation,
        initial.revision,
        row.kind,
        row.public_id,
        row.hostname,
        row.alias,
      )
      .run();
    if (result.meta.changes === 1) return destination;
    if (row.kind === 'document') return null;
  }
  return null;
}

export async function hasShareGrant(
  db: CatalogDatabase,
  id: number,
  token: string,
  domain: string,
  host: string,
) {
  const root = domain === host;
  return !!(await db
    .prepare(
      `SELECT 1 FROM share_reader_sessions g ${activeGrant}
 AND g.publication_id=? AND g.digest=? AND g.host=? AND l.domain=? AND ${root ? "p.kind='document'" : liveSite}`,
    )
    .bind(id, await digest(token), host, domain, ...(root ? [] : [host, host]))
    .first());
}

export async function startShareHandoff(
  db: CatalogDatabase,
  handle: string,
  key: string,
  domain: string,
  host: string,
  hash: string,
) {
  const row = await db
    .prepare(
      `INSERT OR IGNORE INTO share_reader_tickets(digest,publication_id,handle,host,revision,generation,verified_at,deadline,expires)
 SELECT ?,c.publication_id,c.handle,?,g.revision,g.generation,g.verified_at,g.deadline,min(c.expires,${sqlNow}+30000)
 FROM reader_challenges c JOIN share_reader_sessions g ON g.publication_id=c.publication_id AND g.revision=c.revision
 ${activeGrant} AND ${liveSite} AND c.handle=? AND c.ticket IS NULL AND c.expires>${sqlNow}
 AND g.digest=? AND g.host=? AND l.domain=?`,
    )
    .bind(hash, host, host, host, handle, key, domain, domain)
    .run();
  return row.meta.changes === 1;
}

export async function consumeShareHandoff(
  db: CatalogDatabase,
  domain: string,
  host: string,
  key: string,
  hash: string,
) {
  // A share ticket never occupies the password ticket column. An older
  // Worker therefore cannot accidentally turn a bearer link into a password grant.
  const from = `FROM share_reader_tickets g JOIN reader_challenges c ON c.handle=g.handle AND c.publication_id=g.publication_id AND c.revision=g.revision
 ${activeGrant} AND ${liveSite} AND c.ticket IS NULL AND c.expires>${sqlNow} AND c.browser=? AND g.expires>${sqlNow}
 AND g.digest=? AND g.host=? AND l.domain=?`;
  const bindings = [host, host, key, hash, host, domain];
  const next = await db
    .prepare('SELECT c.destination,c.handle ' + from)
    .bind(...bindings)
    .first<{ destination: string; handle: string }>();
  if (!next || new URL(next.destination).origin !== 'https://' + host) return null;
  const [issued, consumed] = await db.batch([
    db
      .prepare(
        `INSERT OR REPLACE INTO share_reader_sessions(publication_id,digest,host,revision,generation,verified_at,deadline)
 SELECT g.publication_id,c.browser,g.host,g.revision,g.generation,g.verified_at,g.deadline ${from} AND c.handle=? AND c.destination=?`,
      )
      .bind(...bindings, next.handle, next.destination),
    db
      .prepare(
        `DELETE FROM reader_challenges WHERE handle=? AND browser=? AND EXISTS(SELECT 1 FROM share_reader_tickets WHERE digest=? AND handle=?)`,
      )
      .bind(next.handle, key, hash, next.handle),
  ]);
  // D1 can count both the challenge and its cascading ticket deletion.
  return issued?.meta.changes && consumed?.meta.changes ? next.destination : null;
}
