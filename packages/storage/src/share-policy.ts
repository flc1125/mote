import type { CatalogDatabase } from './catalog.js';

export const sqlNow = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
export const hasShareLinks = (db: CatalogDatabase) =>
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='publication_share_links'")
    .first();

export function invalidateShare(
  db: CatalogDatabase,
  op: string,
  action: string,
  end: number | null = null,
) {
  const id = '(SELECT publication_id FROM operations WHERE operation_id=?)';
  const revision = '(SELECT access_revision FROM publications WHERE id=publication_id)';
  const writes = [];
  if (action === 'delete') {
    writes.push(
      db.prepare('DELETE FROM publication_share_links WHERE publication_id=' + id).bind(op),
    );
    return writes;
  }
  if (action === 'revoke') {
    // Session revocation bumps access_revision. Only carry forward a previously valid link.
    writes.push(
      db
        .prepare(
          `UPDATE publication_share_links SET revision=revision+1 WHERE publication_id=${id} AND revision+1=${revision}`,
        )
        .bind(op),
    );
  } else {
    // A change in access_revision on expiry means the old deadline had already elapsed.
    writes.push(
      db
        .prepare(
          `UPDATE publication_share_links SET digest=NULL WHERE publication_id=${id} AND revision<>${revision}`,
        )
        .bind(op),
    );
  }
  for (const table of ['share_reader_sessions', 'share_reader_tickets']) {
    writes.push(
      db
        .prepare(`DELETE FROM ${table} WHERE publication_id=${id} AND revision<>${revision}`)
        .bind(op),
    );
    if (end !== null)
      writes.push(
        db
          .prepare(`UPDATE ${table} SET deadline=min(deadline,?) WHERE publication_id=${id}`)
          .bind(end, op),
      );
  }
  return writes;
}

// Fail the activation batch if the deadline elapsed during the upload or the row was not inserted.
export function assertShare(db: CatalogDatabase, op: string, hash: string) {
  return db
    .prepare(
      `UPDATE operations SET result=NULL WHERE operation_id=? AND NOT EXISTS(
 SELECT 1 FROM publication_share_links l JOIN publications p ON l.publication_id=p.id
 WHERE p.id=operations.publication_id AND p.state='active' AND p.access_mode='password'
 AND l.digest=? AND l.generation=p.revision AND l.revision=p.access_revision
 AND (p.expires_at IS NULL OR p.expires_at>${sqlNow})
 AND (l.expires_at IS NULL OR (l.expires_at>${sqlNow} AND (p.expires_at IS NULL OR l.expires_at<=p.expires_at OR operations.action='rotate-share-link')))
 AND EXISTS(SELECT 1 FROM publication_passwords WHERE publication_id=p.id))`,
    )
    .bind(op, hash);
}

export const shareUrl = (domain: string, secret: string) => 'https://' + domain + '/s#' + secret;
export const utc = (n: number | null) => (n === null ? null : new Date(n).toISOString());
export const effectiveEnd = (publication: number | null, link: number | null) =>
  publication === null ? link : link === null ? publication : Math.min(publication, link);
