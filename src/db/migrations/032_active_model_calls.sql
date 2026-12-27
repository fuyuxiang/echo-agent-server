ALTER TABLE model_calls ADD COLUMN last_activity_at INTEGER;
CREATE INDEX idx_calls_active ON model_calls(COALESCE(last_activity_at, started_at)) WHERE outcome = 'running';
