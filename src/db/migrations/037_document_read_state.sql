-- Unassessed historical files retain their previous chunks and access rules.
ALTER TABLE documents ADD COLUMN visual_status TEXT NOT NULL DEFAULT 'unverified'
  CHECK (visual_status IN ('unverified','not_required','unavailable'));

-- Only keyed connection fingerprints, synthetic probe results and expiry data.
CREATE TABLE document_model_probes (
  identity TEXT PRIMARY KEY, proof_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('verified','unsupported','temporary')),
  main_images INTEGER NOT NULL CHECK(main_images>=0), checked_at INTEGER NOT NULL
);
