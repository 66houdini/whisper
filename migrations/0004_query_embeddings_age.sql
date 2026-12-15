-- M6 review: the sweep prunes cached question embeddings by age; this index keeps that a range read.
CREATE INDEX IF NOT EXISTS query_embeddings_created ON query_embeddings (created_ms);
