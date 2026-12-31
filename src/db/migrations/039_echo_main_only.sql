-- Keep the legacy readiness list for review, without copying any credentials.
CREATE TABLE echo_legacy_readiness (
  id TEXT PRIMARY KEY, required_capabilities TEXT NOT NULL, migrated_at INTEGER NOT NULL
);
INSERT INTO echo_legacy_readiness
SELECT id,required_capabilities,unixepoch()*1000 FROM model_configs
WHERE EXISTS (SELECT 1 FROM json_each(required_capabilities) WHERE value IN ('vlm','ocr'));

-- Retain a mandatory independent library dependency when it has been used
-- outside a project. Other businesses' checks and all connection keys survive.
UPDATE model_configs SET required_capabilities=(
 SELECT json_group_array(CASE WHEN r.value IN ('vlm','ocr') THEN 'kb_' || r.value ELSE r.value END)
 FROM json_each(model_configs.required_capabilities) r
 WHERE r.value NOT IN ('vlm','ocr') OR EXISTS (
   SELECT 1 FROM model_calls c JOIN documents d ON d.id=c.asset_id
   WHERE c.source=CASE r.value WHEN 'vlm' THEN 'vision' ELSE 'ocr' END
     AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.scope_id=d.scope_id)
 )
) WHERE id IN (SELECT id FROM echo_legacy_readiness);

-- A previous attachment grant cannot establish consent for the new recipient
-- policy. Preserve all original messages, attachments and historical replies.
UPDATE project_chat_jobs SET status='cancelled',lease_id=NULL,lease_until=NULL,updated_at=unixepoch()*1000
WHERE status IN ('queued','running','failed') AND target_id='echo' AND source_message_id IN (
 SELECT message_id FROM project_echo_inputs WHERE file_count>0 OR json_extract(request_json,'$.ocrFallbackHost') IS NOT NULL
);
