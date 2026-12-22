-- A one-shot approval is scoped to the assignee, device and task revision.
-- The server never runs a user's local tools itself.
CREATE TABLE project_execution_grants (
 task_id TEXT PRIMARY KEY REFERENCES project_tasks(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 id TEXT NOT NULL UNIQUE,
 device_id TEXT NOT NULL,
 revision INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 FOREIGN KEY (project_id, actor_id) REFERENCES project_members(project_id,user_id) ON DELETE CASCADE
);
CREATE TABLE project_execution_claims (
 task_id TEXT PRIMARY KEY REFERENCES project_tasks(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL,
 task_revision INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 run_id TEXT,
 FOREIGN KEY (project_id, actor_id) REFERENCES project_members(project_id,user_id) ON DELETE CASCADE
);
CREATE INDEX project_execution_claim_actor ON project_execution_claims(project_id,actor_id);
CREATE INDEX project_execution_grant_actor ON project_execution_grants(project_id,actor_id);
CREATE INDEX project_runs_task_status ON project_runs(task_id,status,task_revision);
CREATE TRIGGER project_revoke_grant_on_task_change AFTER UPDATE OF revision ON project_tasks
BEGIN
 DELETE FROM project_execution_grants WHERE task_id=NEW.id AND revision<>NEW.revision;
END;
CREATE TRIGGER project_revoke_on_demotion AFTER UPDATE OF role ON project_members
WHEN NEW.role='viewer'
BEGIN
 DELETE FROM project_execution_grants WHERE project_id=NEW.project_id AND actor_id=NEW.user_id;
 DELETE FROM project_execution_claims WHERE project_id=NEW.project_id AND actor_id=NEW.user_id;
END;
