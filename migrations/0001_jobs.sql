-- Jobs and per-step attempt counters (M3). Applied with `wrangler d1 migrations apply`.
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL UNIQUE,
  api_key TEXT NOT NULL,
  manifest TEXT NOT NULL,          -- JSON ChunkManifest
  state TEXT NOT NULL,
  run_no INTEGER NOT NULL,
  estimate_mn INTEGER NOT NULL,
  enqueued_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  eligible_after_ms INTEGER,
  failure TEXT                     -- JSON { step, error } or NULL
);

CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs (state, enqueued_at_ms, id);

CREATE TABLE IF NOT EXISTS attempt_counters (
  job_id TEXT NOT NULL,
  step TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (job_id, step)
);
