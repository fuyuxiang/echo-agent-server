-- One confirmation owns the complete set of work items. A retry can look up
-- the original IDs even if the initiating renderer never received its response.
CREATE TABLE project_assignments (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 actor_id TEXT NOT NULL REFERENCES users(id),
 request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL,
 sources_hash TEXT NOT NULL,
 sources_json TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 UNIQUE(project_id, actor_id, request_key),
 UNIQUE(project_id, sources_hash)
);

-- Existing work items can acquire structured inputs and dependencies without
-- obtaining a fictitious batch or changing their original task/session IDs.
CREATE TABLE project_task_context (
 task_id TEXT PRIMARY KEY REFERENCES project_tasks(id) ON DELETE CASCADE,
 assignment_id TEXT REFERENCES project_assignments(id),
 item_id TEXT,
 executor TEXT CHECK(executor IN ('human','echo')),
 reviewer_id TEXT REFERENCES users(id),
 due_at TEXT,
 expected_outputs TEXT,
 expert_ids TEXT NOT NULL DEFAULT '[]',
 collaborator_ids TEXT NOT NULL DEFAULT '[]',
 source_message_ids TEXT NOT NULL DEFAULT '[]',
 input_resources TEXT NOT NULL DEFAULT '[]',
 UNIQUE(assignment_id,item_id)
);

CREATE TABLE project_task_dependencies (
 task_id TEXT NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
 predecessor_id TEXT NOT NULL REFERENCES project_tasks(id),
 CHECK(task_id<>predecessor_id),
 PRIMARY KEY(task_id,predecessor_id)
);
CREATE INDEX project_task_successors ON project_task_dependencies(predecessor_id);
