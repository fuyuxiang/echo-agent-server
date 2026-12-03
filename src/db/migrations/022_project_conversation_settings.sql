ALTER TABLE projects ADD COLUMN conversation_settings_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE projects ADD COLUMN conversation_model_id TEXT;

CREATE TABLE project_conversation_knowledge_scopes (
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 scope_id TEXT NOT NULL REFERENCES scopes(id) ON DELETE CASCADE,
 PRIMARY KEY(project_id,scope_id)
);
CREATE INDEX idx_project_conversation_knowledge_scope ON project_conversation_knowledge_scopes(scope_id,project_id);

-- Older timeline pages are cached by history revision. External evidence must
-- invalidate those pages for every linked project as soon as it changes.
DROP TRIGGER project_chat_history_document_changed;
CREATE TRIGGER project_chat_history_document_changed AFTER UPDATE OF scope_id,sensitivity,status,family_id ON documents
 WHEN NEW.scope_id IS NOT OLD.scope_id OR NEW.sensitivity IS NOT OLD.sensitivity OR NEW.status IS NOT OLD.status OR NEW.family_id IS NOT OLD.family_id
 BEGIN
  UPDATE projects SET conversation_history_revision=conversation_history_revision+1
   WHERE scope_id IN (OLD.scope_id,NEW.scope_id) OR id IN (
    SELECT project_id FROM project_conversation_knowledge_scopes WHERE scope_id IN (OLD.scope_id,NEW.scope_id)
   );
 END;

DROP TRIGGER project_chat_history_document_removed;
CREATE TRIGGER project_chat_history_document_removed AFTER DELETE ON documents
 BEGIN
  UPDATE projects SET conversation_history_revision=conversation_history_revision+1
   WHERE scope_id=OLD.scope_id OR id IN (
    SELECT project_id FROM project_conversation_knowledge_scopes WHERE scope_id=OLD.scope_id
   );
 END;

DROP TRIGGER project_chat_history_family_changed;
CREATE TRIGGER project_chat_history_family_changed AFTER UPDATE OF scope_id,state,current_document_id ON document_families
 WHEN NEW.scope_id IS NOT OLD.scope_id OR NEW.state IS NOT OLD.state OR NEW.current_document_id IS NOT OLD.current_document_id
 BEGIN
  UPDATE projects SET conversation_history_revision=conversation_history_revision+1
   WHERE scope_id IN (OLD.scope_id,NEW.scope_id) OR id IN (
    SELECT project_id FROM project_conversation_knowledge_scopes WHERE scope_id IN (OLD.scope_id,NEW.scope_id)
   );
 END;
