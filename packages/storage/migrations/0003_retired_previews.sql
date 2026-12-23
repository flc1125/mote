-- Keep preview capabilities reserved after their deployment rows are removed.
CREATE TABLE retired_previews (
  digest TEXT PRIMARY KEY NOT NULL
);
