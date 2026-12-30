-- Keep names reserved for the original site even after unbinding.
CREATE TABLE site_aliases (
  digest TEXT PRIMARY KEY NOT NULL,
  site_id TEXT REFERENCES sites(site_id),
  hostname TEXT UNIQUE COLLATE NOCASE,
  state TEXT NOT NULL CHECK (
    (state='bound' AND site_id IS NOT NULL AND hostname IS NOT NULL) OR
    (state='reserved' AND site_id IS NOT NULL AND hostname IS NULL) OR
    (state='retired' AND site_id IS NULL AND hostname IS NULL)
  )
);
CREATE UNIQUE INDEX bound_alias_per_site ON site_aliases(site_id) WHERE state='bound';
CREATE INDEX aliases_by_site ON site_aliases(site_id);
