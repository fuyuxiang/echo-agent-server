CREATE TABLE project_chat_read_states (
 project_id TEXT NOT NULL,
 user_id TEXT NOT NULL,
 last_read_sequence INTEGER NOT NULL CHECK(last_read_sequence > 0),
 PRIMARY KEY(project_id,user_id),
 FOREIGN KEY(project_id,user_id) REFERENCES project_members(project_id,user_id) ON DELETE CASCADE
);
