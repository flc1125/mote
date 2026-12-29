-- Password sessions and single-click grants must never be interchangeable.
CREATE TABLE publication_share_links (
  publication_id INTEGER PRIMARY KEY REFERENCES publications(id),
  domain TEXT NOT NULL,
  digest TEXT UNIQUE,
  generation INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER,
  CHECK (expires_at IS NULL OR expires_at > issued_at)
);
CREATE TABLE share_reader_sessions (
  publication_id INTEGER NOT NULL REFERENCES publication_share_links(publication_id) ON DELETE CASCADE,
  digest TEXT NOT NULL,
  host TEXT NOT NULL,
  revision INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  PRIMARY KEY (publication_id, digest, host)
);
CREATE INDEX share_sessions_due ON share_reader_sessions(deadline);
CREATE TABLE share_reader_tickets (
  digest TEXT PRIMARY KEY NOT NULL,
  publication_id INTEGER NOT NULL REFERENCES publication_share_links(publication_id) ON DELETE CASCADE,
  handle TEXT NOT NULL UNIQUE REFERENCES reader_challenges(handle) ON DELETE CASCADE,
  host TEXT NOT NULL,
  revision INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX share_tickets_by_publication ON share_reader_tickets(publication_id);
CREATE INDEX share_tickets_due ON share_reader_tickets(expires);
