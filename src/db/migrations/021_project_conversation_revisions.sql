ALTER TABLE project_chat_messages ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE project_chat_messages ADD COLUMN edited_at INTEGER;
ALTER TABLE project_chat_messages ADD COLUMN withdrawn_at INTEGER;
ALTER TABLE project_chat_messages ADD COLUMN message_guards_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE project_chat_expert_memories ADD COLUMN message_guards_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE project_chat_message_history (
 message_id TEXT NOT NULL REFERENCES project_chat_messages(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL,
 text TEXT NOT NULL,
 changed_by TEXT NOT NULL REFERENCES users(id),
 changed_at INTEGER NOT NULL,
 PRIMARY KEY(message_id,revision)
);

UPDATE project_chat_messages AS m
 SET message_guards_json=json_array(json_array(m.reply_to,1))
 WHERE m.reply_to IS NOT NULL AND m.author_kind IN ('expert','echo');
UPDATE project_chat_expert_memories AS mem
 SET message_guards_json=json_array(json_array(mem.source_message_id,1));

ALTER TABLE projects ADD COLUMN conversation_history_revision INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER project_chat_history_message_changed AFTER UPDATE OF revision ON project_chat_messages
 WHEN NEW.revision <> OLD.revision
 BEGIN
  UPDATE projects SET conversation_history_revision=conversation_history_revision+1 WHERE id=NEW.project_id;
 END;

CREATE TRIGGER project_chat_history_document_changed AFTER UPDATE OF scope_id,sensitivity,status,family_id ON documents
 WHEN NEW.scope_id IS NOT OLD.scope_id OR NEW.sensitivity IS NOT OLD.sensitivity OR NEW.status IS NOT OLD.status OR NEW.family_id IS NOT OLD.family_id
 BEGIN
  UPDATE projects SET conversation_history_revision=conversation_history_revision+1 WHERE scope_id IN (OLD.scope_id,NEW.scope_id);
 END;

CREATE TRIGGER project_chat_history_document_removed AFTER DELETE ON documents
 BEGIN
  UPDATE projects SET conversation_history_revision=conversation_history_revision+1 WHERE scope_id=OLD.scope_id;
 END;

CREATE TRIGGER project_chat_history_family_changed AFTER UPDATE OF scope_id,state,current_document_id ON document_families
 WHEN NEW.scope_id IS NOT OLD.scope_id OR NEW.state IS NOT OLD.state OR NEW.current_document_id IS NOT OLD.current_document_id
 BEGIN
  UPDATE projects SET conversation_history_revision=conversation_history_revision+1 WHERE scope_id IN (OLD.scope_id,NEW.scope_id);
 END;
