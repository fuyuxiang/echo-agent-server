-- The checkpoint stores no page text or file paths. Sealed working copies live
-- outside the database and knowledge library until the job reaches a terminal state.
ALTER TABLE project_chat_jobs ADD COLUMN page_resumes INTEGER NOT NULL DEFAULT 0;
CREATE TABLE project_echo_pages (
 job_id TEXT NOT NULL REFERENCES project_chat_jobs(id) ON DELETE CASCADE,
 message_id TEXT NOT NULL REFERENCES project_chat_messages(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL,
 file_id TEXT NOT NULL REFERENCES project_chat_files(id) ON DELETE CASCADE,
 version INTEGER NOT NULL,
 page INTEGER NOT NULL,
 stage TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('running','read','failed','partial','blank')),
 result_id TEXT,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY(job_id,file_id,revision,version,page,stage)
);
CREATE TABLE project_echo_retired_pages (result_id TEXT PRIMARY KEY);
CREATE TRIGGER project_echo_page_retire AFTER DELETE ON project_echo_pages
WHEN OLD.result_id IS NOT NULL
BEGIN
 INSERT OR IGNORE INTO project_echo_retired_pages VALUES(OLD.result_id);
END;
CREATE TRIGGER project_echo_page_done AFTER UPDATE OF status ON project_chat_jobs
WHEN NEW.status IN ('completed','cancelled','failed')
BEGIN
 DELETE FROM project_echo_pages WHERE job_id=OLD.id;
END;
CREATE TRIGGER project_echo_page_revision AFTER UPDATE OF revision,withdrawn_at ON project_chat_messages
BEGIN
 DELETE FROM project_echo_pages WHERE message_id=OLD.id OR job_id IN
  (SELECT id FROM project_chat_jobs WHERE source_message_id=OLD.id);
END;
CREATE TRIGGER project_echo_page_leave AFTER DELETE ON project_members
BEGIN
 DELETE FROM project_echo_pages WHERE job_id IN
  (SELECT id FROM project_chat_jobs WHERE project_id=OLD.project_id AND triggering_user_id=OLD.user_id);
END;
CREATE TRIGGER project_echo_page_role AFTER UPDATE OF role,joined_at ON project_members
WHEN NEW.role<>OLD.role OR NEW.joined_at<>OLD.joined_at
BEGIN
 DELETE FROM project_echo_pages WHERE job_id IN
  (SELECT id FROM project_chat_jobs WHERE project_id=OLD.project_id AND triggering_user_id=OLD.user_id);
END;
CREATE TRIGGER project_echo_page_delete AFTER UPDATE OF deleted_at ON projects
WHEN NEW.deleted_at IS NOT NULL
BEGIN
 DELETE FROM project_echo_pages WHERE job_id IN (SELECT id FROM project_chat_jobs WHERE project_id=OLD.id);
END;
