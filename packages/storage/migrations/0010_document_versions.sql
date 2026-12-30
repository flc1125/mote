-- Null head and high water mark identify an unconverted document.
ALTER TABLE publications ADD COLUMN document_version INTEGER CHECK (document_version>0);
ALTER TABLE publications ADD COLUMN document_max INTEGER CHECK (
  (document_max IS NULL AND document_version IS NULL) OR
  (kind='document' AND document_max IS NOT NULL AND document_version IS NOT NULL
    AND document_max>=document_version AND document_max>=2)
);

CREATE TABLE document_versions (
  publication_id INTEGER NOT NULL REFERENCES publications(id),
  version INTEGER NOT NULL CHECK (version>0),
  ref TEXT UNIQUE,
  deletion_op TEXT UNIQUE REFERENCES operations(operation_id),
  state TEXT NOT NULL DEFAULT 'committed' CHECK (state IN ('committed','deleting','deleted')),
  actor_id TEXT,
  source TEXT NOT NULL,
  title TEXT,
  filename TEXT,
  bytes INTEGER NOT NULL CHECK (bytes>=0),
  asset_count INTEGER NOT NULL CHECK (asset_count>=0),
  committed_at TEXT NOT NULL,
  CHECK ((version=1 AND ref IS NULL) OR (version>1 AND ref IS NOT NULL)),
  PRIMARY KEY (publication_id,version)
);

-- Never reassign a retired image URL to different bytes.
CREATE TABLE document_asset_ids (
  publication_id INTEGER NOT NULL REFERENCES publications(id),
  asset_id TEXT NOT NULL,
  PRIMARY KEY(publication_id, asset_id)
);
CREATE INDEX document_pending ON operations(publication_id,action) WHERE result='pending';

-- Widen the action check without changing or dropping any existing leases or receipts.
ALTER TABLE publication_requests RENAME TO original_requests;
-- Only the instance-scoped digest survives the query window. No sharing
-- capability, password, uploaded content or serialized response is stored.
CREATE TABLE publication_requests (
  digest TEXT NOT NULL PRIMARY KEY,
  subject_digest TEXT,
  space_digest TEXT,
  action TEXT CHECK (action IN ('create-document','create-site','deploy-site','save-draft','promote-draft','update-document','rollback-document')),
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
INSERT INTO publication_requests SELECT * FROM original_requests;
DROP TABLE original_requests;
CREATE INDEX requests_by_subject ON publication_requests(subject_digest,status,finished_at) WHERE subject_digest IS NOT NULL;
CREATE INDEX requests_by_space ON publication_requests(space_digest,status,finished_at) WHERE space_digest IS NOT NULL;
CREATE INDEX requests_by_publication ON publication_requests(publication_id,version) WHERE publication_id IS NOT NULL;
CREATE INDEX requests_due ON publication_requests(lease_until) WHERE status='pending' AND executor IS NOT NULL;
CREATE INDEX requests_expiring ON publication_requests(retain_until) WHERE retain_until IS NOT NULL;
