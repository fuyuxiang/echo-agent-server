-- Only future human turns are eligible. Do not replay historical conversations
-- through a newly configured model, or retain a second copy of a queued prompt.
CREATE TABLE project_memory_queue (
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 message_id TEXT NOT NULL UNIQUE REFERENCES project_chat_messages(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL,
 author_role TEXT NOT NULL CHECK(author_role IN ('admin','collaborator')),
 joined_at INTEGER NOT NULL,
 model_revision INTEGER NOT NULL,
 gateway_revision INTEGER NOT NULL,
 lease_id TEXT,
 lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX project_memory_queue_order ON project_memory_queue(project_id,seq);

-- Versioned AI evidence is distinct from manual decisions. Old versions are
-- retained for provenance, never included in a fresh snapshot.
CREATE TABLE project_automatic_memories (
 id TEXT NOT NULL,
 revision INTEGER NOT NULL,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 topic TEXT NOT NULL,
 module TEXT,
 kind TEXT NOT NULL CHECK(kind IN ('constraint','experience')),
 content TEXT NOT NULL,
 source_message_id TEXT NOT NULL REFERENCES project_chat_messages(id) ON DELETE CASCADE,
 source_revision INTEGER NOT NULL,
 joined_at INTEGER NOT NULL,
 active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
 retired_by_message_id TEXT REFERENCES project_chat_messages(id) ON DELETE SET NULL,
 PRIMARY KEY(id,revision)
);
CREATE INDEX project_memory_current ON project_automatic_memories(project_id,active);
CREATE INDEX project_memory_source ON project_automatic_memories(source_message_id);
CREATE UNIQUE INDEX project_memory_one_topic ON project_automatic_memories
 (project_id,lower(COALESCE(module,'')),lower(topic)) WHERE active=1;

-- Invalidate before another reader can observe an edit or withdrawal. Late
-- completions have neither a valid lease nor a matching message revision.
CREATE TRIGGER project_memory_message_changed AFTER UPDATE OF revision ON project_chat_messages
 WHEN OLD.revision <> NEW.revision AND NEW.author_kind='human'
 BEGIN
  DELETE FROM project_memory_queue WHERE message_id=OLD.id;
  UPDATE project_automatic_memories SET active=0 WHERE source_message_id=OLD.id AND active=1;
  UPDATE projects SET revision=revision+1 WHERE id=OLD.project_id AND changes()>0;
 END;

-- An earlier membership does not reauthorize pending writes after reinvitation.
CREATE TRIGGER project_memory_member_removed AFTER DELETE ON project_members BEGIN
 DELETE FROM project_memory_queue WHERE project_id=OLD.project_id AND message_id IN
   (SELECT id FROM project_chat_messages WHERE project_id=OLD.project_id AND author_id=OLD.user_id);
 UPDATE project_automatic_memories SET active=0 WHERE project_id=OLD.project_id AND active=1
   AND source_message_id IN (SELECT id FROM project_chat_messages WHERE project_id=OLD.project_id AND author_id=OLD.user_id);
END;
CREATE TRIGGER project_memory_role_changed AFTER UPDATE OF role ON project_members WHEN NEW.role<>OLD.role BEGIN
 DELETE FROM project_memory_queue WHERE project_id=OLD.project_id AND message_id IN
   (SELECT id FROM project_chat_messages WHERE project_id=OLD.project_id AND author_id=OLD.user_id);
 UPDATE project_automatic_memories SET active=0 WHERE project_id=OLD.project_id AND active=1
   AND (NEW.role='viewer' OR (kind='constraint' AND NEW.role<>'admin'))
   AND source_message_id IN (SELECT id FROM project_chat_messages WHERE project_id=OLD.project_id AND author_id=OLD.user_id);
END;
CREATE TRIGGER project_memory_author_disabled AFTER UPDATE OF status ON users
 WHEN NEW.status <> 'active' AND OLD.status='active' BEGIN
 DELETE FROM project_memory_queue WHERE message_id IN
   (SELECT id FROM project_chat_messages WHERE author_id=OLD.id);
 UPDATE project_automatic_memories SET active=0 WHERE active=1 AND source_message_id IN
   (SELECT id FROM project_chat_messages WHERE author_id=OLD.id);
END;
