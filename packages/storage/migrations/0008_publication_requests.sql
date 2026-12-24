-- Only the instance-scoped digest survives the query window. No sharing
-- capability, password, uploaded content or serialized response is stored.
CREATE TABLE publication_requests (
  digest TEXT NOT NULL PRIMARY KEY,
  subject_digest TEXT,
  space_digest TEXT,
  action TEXT CHECK (action IN ('create-document','create-site','deploy-site','save-draft','promote-draft')),
  status TEXT CHECK (status IN ('pending','committed','failed')),
  executor TEXT,
  lease_until INTEGER,
  audit_id TEXT UNIQUE,
  publication_id INTEGER,
  expected_revision INTEGER,
  version INTEGER,
  base_version INTEGER,
  access_mode TEXT CHECK (access_mode IN ('link','password','pending')),
  expires_at INTEGER,
  generated INTEGER CHECK (generated IN (0,1)),
  error_code TEXT,
  finished_at INTEGER,
  retain_until INTEGER
);
CREATE INDEX requests_by_subject ON publication_requests(subject_digest,status,finished_at) WHERE subject_digest IS NOT NULL;
CREATE INDEX requests_by_space ON publication_requests(space_digest,status,finished_at) WHERE space_digest IS NOT NULL;
CREATE INDEX requests_by_publication ON publication_requests(publication_id,version) WHERE publication_id IS NOT NULL;
CREATE INDEX requests_due ON publication_requests(lease_until) WHERE status='pending' AND executor IS NOT NULL;
CREATE INDEX requests_expiring ON publication_requests(retain_until) WHERE retain_until IS NOT NULL;

-- Cleanup can outlive the lookup window. The internal audit alone identifies
-- the reserved prefix and keeps outstanding site writers visible to deletion.
CREATE TABLE publication_cleanup (
  audit_id TEXT NOT NULL PRIMARY KEY REFERENCES operations(operation_id) ON DELETE CASCADE,
  ready_at INTEGER NOT NULL,
  swept INTEGER NOT NULL DEFAULT 0 CHECK (swept IN (0,1))
);
CREATE INDEX publication_cleanup_due ON publication_cleanup(ready_at);

CREATE TABLE publication_limits (
  scope TEXT NOT NULL PRIMARY KEY,
  attempts INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
CREATE INDEX publication_limits_due ON publication_limits(reset_at);
