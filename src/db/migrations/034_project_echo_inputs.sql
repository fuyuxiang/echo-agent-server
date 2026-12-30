-- Only a new, explicit Echo request can supply chat files. Never backfill consent.
CREATE TABLE project_echo_inputs (
  message_id TEXT PRIMARY KEY REFERENCES project_chat_messages(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  request_json TEXT NOT NULL,
  file_count INTEGER NOT NULL CHECK(file_count BETWEEN 0 AND 10)
);
