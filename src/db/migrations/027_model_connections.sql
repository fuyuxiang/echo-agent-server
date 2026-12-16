-- managed stays 0 until the old effective settings and secrets have been
-- imported in one transaction. A cleared field must never revive an env value.
ALTER TABLE model_configs ADD COLUMN managed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE model_configs ADD COLUMN project_chat_models TEXT NOT NULL DEFAULT '[]';
ALTER TABLE model_configs ADD COLUMN embed_url TEXT;
ALTER TABLE model_configs ADD COLUMN embed_key_enc TEXT;
ALTER TABLE model_configs ADD COLUMN rerank_url TEXT;
ALTER TABLE model_configs ADD COLUMN rerank_key_enc TEXT;
ALTER TABLE model_configs ADD COLUMN rerank_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE model_configs ADD COLUMN vlm_url TEXT;
ALTER TABLE model_configs ADD COLUMN vlm_key_enc TEXT;
ALTER TABLE model_configs ADD COLUMN vlm_use_chat INTEGER NOT NULL DEFAULT 0;
ALTER TABLE model_configs ADD COLUMN ocr_url TEXT;
ALTER TABLE model_configs ADD COLUMN ocr_key_enc TEXT;
ALTER TABLE model_configs ADD COLUMN transcribe_url TEXT;
ALTER TABLE model_configs ADD COLUMN transcribe_key_enc TEXT;
ALTER TABLE model_configs ADD COLUMN transcribe_model TEXT NOT NULL DEFAULT 'whisper-1';
ALTER TABLE model_configs ADD COLUMN transcribe_timeout_ms INTEGER NOT NULL DEFAULT 600000;
ALTER TABLE model_configs ADD COLUMN required_capabilities TEXT NOT NULL DEFAULT '["chat"]';
ALTER TABLE model_configs ADD COLUMN chat_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE model_configs ADD COLUMN embed_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE model_configs ADD COLUMN rerank_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE model_connection_checks ADD COLUMN target TEXT NOT NULL DEFAULT 'chat';
CREATE INDEX idx_model_checks ON model_connection_checks(target,revision,created_at DESC);
