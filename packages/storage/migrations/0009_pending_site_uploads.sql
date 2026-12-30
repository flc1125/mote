-- Only outstanding Site uploads need to be considered by scheduled recovery.
CREATE INDEX pending_site_uploads ON operations(created_at)
  WHERE result='pending' AND action IN ('deploy','save-draft');
