import { aliasHostname, isSiteId } from '@mote/core';
import { advanceSiteChange, capabilityTombstone, type CatalogDatabase } from './catalog.js';
import type { Target } from './management.js';

export class AliasConflict extends Error {
  constructor() {
    super('Subdomain unavailable');
  }
}

type Site = { id: string; domain: string; spaceId: string };
type AliasTarget = Target & { kind: 'site' };

export async function checkSiteAlias(
  db: CatalogDatabase,
  site: Site,
  name: string | null,
  reserved = '',
) {
  const { id, domain, spaceId } = site;
  if (!isSiteId(id)) return null;
  const hostname = name === null ? null : aliasHostname(name, domain, reserved);
  if (name !== null && !hostname) return null;
  const digest = hostname ? await capabilityTombstone(hostname) : null;
  const row = await db
    .prepare(
      `SELECT p.revision,a.hostname AS current,
    NOT EXISTS(SELECT 1 FROM site_aliases WHERE digest=? AND site_id IS NOT s.site_id) AS available
    FROM sites s JOIN publications p ON p.kind=s.kind AND p.public_id=s.site_id
    LEFT JOIN site_aliases a ON a.site_id=s.site_id AND a.state='bound'
    WHERE s.site_id=? AND s.hostname=? AND s.current_deployment IS NOT NULL
    AND p.space_id=? AND p.state='active' AND p.layout='managed'`,
    )
    .bind(digest, id, id + '.' + domain, spaceId)
    .first<{ revision: number; current: string | null; available: number }>();
  if (!row) return null;
  return {
    revision: row.revision,
    available: Boolean(row.available),
    unchanged: row.current === hostname,
    hostname,
    digest,
  };
}

export async function setSiteAlias(
  db: CatalogDatabase,
  site: AliasTarget,
  name: string | null,
  reserved = '',
) {
  const check = await checkSiteAlias(db, site, name, reserved);
  if (!check?.available || check.revision !== site.revision) return null;
  const { id, domain, revision, spaceId, actorId } = site;
  const { hostname, digest } = check;
  const addresses = {
    url: 'https://' + id + '.' + domain,
    ...(hostname ? { customUrl: 'https://' + hostname } : {}),
  };
  if (check.unchanged) return { ...addresses, revision };
  const op = crypto.randomUUID();
  const now = new Date().toISOString();
  // Recheck ownership and availability inside the batch. Every subsequent
  // statement depends on this operation, including after a zero-row claim.
  const claimed = 'EXISTS(SELECT 1 FROM operations WHERE operation_id=?)';
  const writes = [
    db
      .prepare(
        `INSERT INTO operations(operation_id,publication_id,actor_kind,actor_id,action,result,finished_at,expected_revision)
      SELECT ?,p.id,'user',?,?,'committed',?,p.revision FROM publications p
      JOIN sites s ON s.kind=p.kind AND s.site_id=p.public_id
      WHERE p.space_id=? AND s.site_id=? AND s.hostname=? AND p.revision=?
      AND p.state='active' AND p.layout='managed' AND s.current_deployment IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM site_aliases WHERE digest=? AND site_id IS NOT s.site_id)`,
      )
      .bind(
        op,
        actorId,
        hostname ? 'set-alias' : 'remove-alias',
        now,
        spaceId,
        id,
        id + '.' + domain,
        revision,
        digest,
      ),
    db
      .prepare(
        `UPDATE site_aliases SET hostname=NULL,state='reserved'
      WHERE site_id=? AND state='bound' AND ${claimed}`,
      )
      .bind(id, op),
  ];
  if (hostname)
    writes.push(
      db
        .prepare(
          `INSERT INTO site_aliases(digest,site_id,hostname,state)
        SELECT ?,?,?,'bound' WHERE ${claimed}
        ON CONFLICT(digest) DO UPDATE SET state='bound',hostname=excluded.hostname
        WHERE site_aliases.site_id=excluded.site_id AND site_aliases.state='reserved'`,
        )
        .bind(digest, id, hostname, op),
    );
  writes.push(
    db
      .prepare(
        `UPDATE publications SET revision=revision+1,updated_at=?,${advanceSiteChange}
      WHERE id=(SELECT publication_id FROM operations WHERE operation_id=?) AND revision=?`,
      )
      .bind(now, op, revision),
    db
      .prepare(
        `UPDATE operations SET result=NULL WHERE operation_id=? AND (
        NOT EXISTS(SELECT 1 FROM publications WHERE id=operations.publication_id AND revision=operations.expected_revision+1)
        OR (SELECT hostname FROM site_aliases WHERE site_id=? AND state='bound') IS NOT ?)`,
      )
      .bind(op, id, hostname),
  );
  const result = await db.batch(writes);
  if (result[0]?.meta.changes !== 1) return null;
  return { ...addresses, revision: revision + 1 };
}
