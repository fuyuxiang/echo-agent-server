-- File bytes and names stay on the source message. A missing file must leave a
-- tombstone so a withdrawn input can never turn into an empty, runnable task.
CREATE TABLE project_task_chat_files (
 task_id TEXT NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
 position INTEGER NOT NULL,
 message_id TEXT NOT NULL,
 revision INTEGER NOT NULL,
 file_id TEXT NOT NULL,
 downloaded_revision INTEGER,
 revoked INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (task_id, file_id),
 UNIQUE (task_id, position)
);
CREATE INDEX project_task_file_sources ON project_task_chat_files(message_id);
-- Grant rows are deleted on cancellation or task changes. Keep their request
-- IDs for the lifetime of a file task so retries cannot renew consent.
CREATE TABLE project_task_chat_file_grants (
 task_id TEXT NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
 request_id TEXT NOT NULL,
 PRIMARY KEY (task_id, request_id)
);
CREATE TRIGGER project_task_files_history AFTER UPDATE OF revoked ON project_task_chat_files
WHEN NEW.revoked<>OLD.revoked
BEGIN
 UPDATE projects SET conversation_history_revision=conversation_history_revision+1
  WHERE id=(SELECT project_id FROM project_tasks WHERE id=NEW.task_id);
END;
CREATE TRIGGER project_task_files_changed AFTER UPDATE OF revision,withdrawn_at ON project_chat_messages
WHEN NEW.revision<>OLD.revision OR NEW.withdrawn_at IS NOT NULL
BEGIN
 UPDATE project_task_chat_files SET revoked=1 WHERE message_id=OLD.id;
END;
CREATE TRIGGER project_task_files_role AFTER UPDATE OF role ON project_members
WHEN NEW.role<>OLD.role
BEGIN
 UPDATE project_task_chat_files SET revoked=1 WHERE task_id IN
  (SELECT id FROM project_tasks WHERE project_id=OLD.project_id AND created_by=OLD.user_id);
END;
CREATE TRIGGER project_task_files_leave AFTER DELETE ON project_members
BEGIN
 UPDATE project_task_chat_files SET revoked=1 WHERE task_id IN
  (SELECT id FROM project_tasks WHERE project_id=OLD.project_id AND created_by=OLD.user_id);
END;
CREATE TRIGGER project_task_files_disabled AFTER UPDATE OF status ON users
WHEN NEW.status<>'active'
BEGIN
 UPDATE project_task_chat_files SET revoked=1 WHERE task_id IN
  (SELECT id FROM project_tasks WHERE created_by=OLD.id);
END;
