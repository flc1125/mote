-- Publication tombstones persist. Even deleting the latest site keeps the
-- sequence monotonic. Older sites start at zero without rewriting snapshots.
ALTER TABLE publications ADD COLUMN site_change INTEGER NOT NULL DEFAULT 0;
CREATE INDEX publications_site_change ON publications(kind, site_change) WHERE kind='site';
