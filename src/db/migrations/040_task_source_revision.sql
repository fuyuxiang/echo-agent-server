-- A single handoff uses one exact text revision independently of any file selection.
-- Historical tasks have no verified revision and never receive a newly edited text.
ALTER TABLE project_task_context ADD COLUMN source_revision INTEGER CHECK(source_revision>0);
