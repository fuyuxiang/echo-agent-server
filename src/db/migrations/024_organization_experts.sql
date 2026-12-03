CREATE TABLE organization_experts (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL REFERENCES scopes(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  prompt TEXT NOT NULL,
  skills_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (scope_id, owner_id, name)
);

CREATE INDEX idx_organization_experts_scope_updated
  ON organization_experts(scope_id, updated_at DESC, id);
