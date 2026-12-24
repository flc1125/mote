-- A rollback to the same deployment must not revive a stale draft.
ALTER TABLE sites ADD COLUMN live_generation INTEGER NOT NULL DEFAULT 0 CHECK (live_generation >= 0);

-- A pending deployment is ready for private review only while this row exists.
-- Deletion is represented by the deployment's existing deleting state.
CREATE TABLE site_drafts (
  site_id TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  base_deployment TEXT NOT NULL,
  base_version INTEGER NOT NULL CHECK (base_version > 0),
  base_live_generation INTEGER NOT NULL CHECK (base_live_generation >= 0),
  ref TEXT NOT NULL UNIQUE,
  saved_at TEXT NOT NULL,
  PRIMARY KEY (site_id, deployment_id),
  FOREIGN KEY (site_id, deployment_id)
    REFERENCES deployments(site_id, deployment_id) ON DELETE CASCADE
);

CREATE TABLE draft_grants (
  digest TEXT PRIMARY KEY NOT NULL,
  ref TEXT NOT NULL REFERENCES site_drafts(ref) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('ticket','session')),
  space_id TEXT NOT NULL,
  access_revision INTEGER NOT NULL,
  issued_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL
);
CREATE INDEX draft_grants_by_ref ON draft_grants(ref);
CREATE INDEX draft_grants_by_deadline ON draft_grants(deadline);
