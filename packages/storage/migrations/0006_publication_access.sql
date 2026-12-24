-- All deadlines are UTC epoch milliseconds. Existing publications retain link access.
ALTER TABLE publications ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'link'
  CHECK (access_mode IN ('link','password','pending'));
ALTER TABLE publications ADD COLUMN expires_at INTEGER;
ALTER TABLE publications ADD COLUMN access_revision INTEGER NOT NULL DEFAULT 1;

CREATE TABLE publication_passwords (
  publication_id INTEGER PRIMARY KEY REFERENCES publications(id),
  password_hash TEXT NOT NULL
);
CREATE TABLE reader_sessions (
  publication_id INTEGER NOT NULL REFERENCES publications(id),
  digest TEXT NOT NULL,
  host TEXT NOT NULL,
  revision INTEGER NOT NULL,
  verified_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  PRIMARY KEY (publication_id, digest, host)
);
CREATE INDEX sessions_due ON reader_sessions(deadline);
CREATE TABLE reader_challenges (
  handle TEXT PRIMARY KEY NOT NULL,
  publication_id INTEGER NOT NULL REFERENCES publications(id),
  revision INTEGER NOT NULL,
  browser TEXT NOT NULL,
  destination TEXT NOT NULL,
  expires INTEGER NOT NULL,
  ticket TEXT UNIQUE,
  verified_at INTEGER,
  deadline INTEGER
);
CREATE INDEX challenges_due ON reader_challenges(expires);
CREATE INDEX challenges_by_object ON reader_challenges(publication_id);
CREATE TABLE reader_limits (
  scope TEXT PRIMARY KEY NOT NULL,
  attempts INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
CREATE INDEX limits_due ON reader_limits(reset_at);
