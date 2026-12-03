CREATE TABLE project_chat_messages (
 sequence INTEGER PRIMARY KEY AUTOINCREMENT,
 id TEXT NOT NULL UNIQUE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 author_id TEXT NOT NULL,
 author_name TEXT NOT NULL,
 author_kind TEXT NOT NULL CHECK(author_kind IN ('human','expert','echo','system')),
 author_version INTEGER,
 text TEXT NOT NULL,
 request_key TEXT,
 request_hash TEXT,
 reply_to TEXT REFERENCES project_chat_messages(id),
 root_id TEXT NOT NULL,
 mention_ids_json TEXT NOT NULL DEFAULT '[]',
 attachments_json TEXT NOT NULL DEFAULT '[]',
 references_json TEXT NOT NULL DEFAULT '[]',
 document_guards_json TEXT NOT NULL DEFAULT '[]',
 created_at INTEGER NOT NULL,
 UNIQUE(project_id,author_id,request_key)
);
CREATE INDEX project_chat_order ON project_chat_messages(project_id,sequence);
CREATE INDEX project_chat_root ON project_chat_messages(project_id,root_id);
CREATE VIRTUAL TABLE project_chat_fts USING fts5(search_text, tokenize='unicode61');

CREATE TABLE project_chat_experts (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 id TEXT NOT NULL,
 name TEXT NOT NULL,
 role TEXT NOT NULL,
 instructions TEXT NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('mention','proactive','paused')),
 revision INTEGER NOT NULL DEFAULT 1,
 updated_at INTEGER NOT NULL,
 removed_at INTEGER,
 PRIMARY KEY(project_id,id)
);

CREATE TABLE project_chat_jobs (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 source_message_id TEXT NOT NULL REFERENCES project_chat_messages(id) ON DELETE CASCADE,
 triggering_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 root_id TEXT NOT NULL,
 target_id TEXT NOT NULL,
 target_revision INTEGER,
 trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('mention','route','proactive')),
 status TEXT NOT NULL CHECK(status IN ('queued','running','completed','cancelled','failed')),
 lease_id TEXT,
 lease_until INTEGER,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 UNIQUE(source_message_id,target_id)
);
CREATE INDEX project_chat_jobs_claim ON project_chat_jobs(status,created_at);
CREATE INDEX project_chat_jobs_topic ON project_chat_jobs(project_id,root_id,trigger_kind,status);

CREATE TABLE project_chat_expert_memories (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 expert_id TEXT NOT NULL,
 source_message_id TEXT NOT NULL REFERENCES project_chat_messages(id) ON DELETE CASCADE,
 text TEXT NOT NULL,
 document_guards_json TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 FOREIGN KEY(project_id,expert_id) REFERENCES project_chat_experts(project_id,id) ON DELETE CASCADE,
 UNIQUE(project_id,expert_id,source_message_id)
);
CREATE INDEX project_chat_expert_memory_recent ON project_chat_expert_memories(project_id,expert_id,created_at);

INSERT INTO project_chat_messages (id,project_id,author_id,author_name,author_kind,text,request_key,root_id,created_at)
 SELECT c.id,c.project_id,c.actor_id,u.display_name,'human',c.content,c.request_key,c.id,c.created_at
 FROM project_comments c JOIN users u ON u.id=c.actor_id ORDER BY c.created_at,c.id;

INSERT INTO project_chat_fts (rowid,search_text)
 SELECT sequence,author_name || ' ' || text FROM project_chat_messages;

ALTER TABLE project_tasks ADD COLUMN source_message_id TEXT REFERENCES project_chat_messages(id);
ALTER TABLE project_decisions ADD COLUMN source_message_id TEXT REFERENCES project_chat_messages(id);

CREATE TABLE project_asset_requests (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
 PRIMARY KEY(project_id,actor_id,request_key)
);

CREATE TABLE project_decision_requests (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 request_key TEXT NOT NULL,
 decision_id TEXT NOT NULL REFERENCES project_decisions(id) ON DELETE CASCADE,
 PRIMARY KEY(project_id,actor_id,request_key)
);

ALTER TABLE project_tasks ADD COLUMN review_note TEXT NOT NULL DEFAULT '';
