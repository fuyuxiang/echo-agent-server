ALTER TABLE organization_experts ADD COLUMN capabilities_json TEXT;
ALTER TABLE organization_experts ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0);
ALTER TABLE organization_experts ADD COLUMN withdrawn_at INTEGER;

CREATE INDEX idx_organization_experts_owner_updated
  ON organization_experts(owner_id, updated_at DESC, id);
