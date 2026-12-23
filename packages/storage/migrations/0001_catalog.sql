CREATE TABLE publications (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('document', 'site')),
  public_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  actor_id TEXT,
  creation_op TEXT UNIQUE,
  source TEXT NOT NULL DEFAULT 'unknown',
  layout TEXT NOT NULL CHECK (layout IN ('legacy', 'managed')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'active', 'disabled', 'deleting', 'deleted')),
  title TEXT,
  filename TEXT,
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  display_name TEXT,
  note TEXT,
  favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (kind, public_id)
);
CREATE INDEX publications_by_space ON publications(space_id, updated_at DESC, id DESC);
CREATE INDEX publications_by_state ON publications(space_id, kind, state, updated_at DESC, id DESC);

CREATE TABLE sites (
  site_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL DEFAULT 'site' CHECK (kind = 'site'),
  hostname TEXT NOT NULL COLLATE NOCASE UNIQUE,
  current_deployment TEXT,
  current_state TEXT NOT NULL DEFAULT 'committed' CHECK (current_state = 'committed'),
  FOREIGN KEY (kind, site_id) REFERENCES publications(kind, public_id),
  FOREIGN KEY (site_id, current_deployment, current_state)
    REFERENCES deployments(site_id, deployment_id, state)
);

CREATE TABLE deployments (
  site_id TEXT NOT NULL REFERENCES sites(site_id),
  deployment_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  preview_id TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL CHECK (version > 0),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','committed','deleting','deleted')),
  manifest_key TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  committed_at TEXT,
  PRIMARY KEY (site_id, deployment_id),
  UNIQUE (site_id, version),
  UNIQUE (site_id, deployment_id, state)
);

CREATE TABLE operations (
  operation_id TEXT PRIMARY KEY NOT NULL,
  publication_id INTEGER NOT NULL REFERENCES publications(id),
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  previous_version TEXT,
  next_version TEXT,
  result TEXT NOT NULL CHECK (result IN ('pending','committed','failed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);
CREATE INDEX operations_by_object ON operations(publication_id, created_at);

CREATE TABLE cleanup_jobs (
  id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL REFERENCES operations(operation_id),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','done','failed')),
  cursor TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX cleanup_due ON cleanup_jobs(state, retry_at);
