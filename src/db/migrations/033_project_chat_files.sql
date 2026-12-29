-- Conversation files live only on their message, outside the knowledge library.
CREATE TABLE project_chat_files (
 id TEXT PRIMARY KEY,
 message_id TEXT NOT NULL REFERENCES project_chat_messages(id) ON DELETE CASCADE,
 position INTEGER NOT NULL,
 name TEXT NOT NULL,
 mime TEXT NOT NULL,
 data BLOB NOT NULL,
 UNIQUE(message_id,position)
);
