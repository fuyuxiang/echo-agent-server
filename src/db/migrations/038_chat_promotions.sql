-- Keep provenance after a message is withdrawn; the document is an independent copy.
-- Request idempotency uses project_asset_requests (including obsolete versions).
CREATE TABLE project_chat_promotions (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 file_id TEXT NOT NULL,
 message_id TEXT NOT NULL,
 revision INTEGER NOT NULL,
 actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
 document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
 family_id TEXT NOT NULL REFERENCES document_families(id) ON DELETE CASCADE,
 created_at INTEGER NOT NULL,
 PRIMARY KEY(project_id,file_id)
);
CREATE INDEX project_chat_promotion_family ON project_chat_promotions(project_id,family_id);
