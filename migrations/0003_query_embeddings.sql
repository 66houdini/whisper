-- M6: question embeddings, so a repeated question is not embedded (or paid for) again.
-- cache_key is sha256(apiKey | model | normalised question): per key, so one key's cache
-- never tells it what another key asked. vector is the embedding as a JSON array.
CREATE TABLE IF NOT EXISTS query_embeddings (
  cache_key TEXT PRIMARY KEY,
  vector TEXT NOT NULL,
  created_ms INTEGER NOT NULL
);
