-- Unreleased files stay out of documents, search and project conversation.
CREATE TABLE project_deliveries (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 task_id TEXT NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
 version INTEGER NOT NULL CHECK(version > 0),
 status TEXT NOT NULL CHECK(status IN ('submitted','returned','accepted','published')),
 submitter_id TEXT NOT NULL REFERENCES users(id),
 reviewer_id TEXT REFERENCES users(id),
 submitted_at INTEGER NOT NULL,
 note TEXT NOT NULL DEFAULT '',
 title TEXT NOT NULL,
 byte_size INTEGER NOT NULL CHECK(byte_size > 0),
 content_hash TEXT NOT NULL,
 private_key TEXT UNIQUE,
 document_id TEXT REFERENCES documents(id),
 reviewed_by TEXT REFERENCES users(id),
 reviewed_at INTEGER,
 review_note TEXT NOT NULL DEFAULT '',
 published_by TEXT REFERENCES users(id),
 published_at INTEGER,
 message_id TEXT REFERENCES project_chat_messages(id),
 CHECK(private_key IS NOT NULL OR document_id IS NOT NULL),
 CHECK(status != 'published' OR (document_id IS NOT NULL AND published_at IS NOT NULL AND published_by IS NOT NULL AND message_id IS NOT NULL)),
 CHECK(status = 'submitted' OR (reviewed_at IS NOT NULL AND reviewed_by IS NOT NULL)),
 UNIQUE(project_id,task_id,version)
);

-- Idempotency has project + account scope and spans submit, review and publish.
CREATE TABLE project_delivery_requests (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 actor_id TEXT NOT NULL REFERENCES users(id),
 request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 delivery_id TEXT NOT NULL REFERENCES project_deliveries(id) ON DELETE CASCADE,
 result_revision INTEGER NOT NULL,
 PRIMARY KEY(project_id,actor_id,request_key)
);
