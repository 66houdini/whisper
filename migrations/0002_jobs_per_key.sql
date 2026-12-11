-- M5: deduplication is per key, so content_hash is unique per api_key rather than globally.
-- SQLite cannot drop a UNIQUE constraint in place: rebuild the table and copy the rows.
-- Also adds chunk_audio: JSON [{ sha256, measuredSec }] per chunk, pinned when the job is created.
CREATE TABLE jobs_new (
  id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  api_key TEXT NOT NULL,
  manifest TEXT NOT NULL,          -- JSON ChunkManifest
  state TEXT NOT NULL,
  run_no INTEGER NOT NULL,
  estimate_mn INTEGER NOT NULL,
  enqueued_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  eligible_after_ms INTEGER,
  failure TEXT,                    -- JSON { step, error } or NULL
  chunk_audio TEXT,                -- JSON [{ sha256, measuredSec }] or NULL (jobs from before M5)
  UNIQUE (api_key, content_hash)
);

INSERT INTO jobs_new (id, content_hash, api_key, manifest, state, run_no, estimate_mn, enqueued_at_ms, updated_at_ms, eligible_after_ms, failure)
  SELECT id, content_hash, api_key, manifest, state, run_no, estimate_mn, enqueued_at_ms, updated_at_ms, eligible_after_ms, failure FROM jobs;

DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs (state, enqueued_at_ms, id);
