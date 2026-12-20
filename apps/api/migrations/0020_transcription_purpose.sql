-- Voice-note transcription is a metered AI purpose like every other call.
DO $$
DECLARE n text;
BEGIN
  SELECT conname INTO n FROM pg_constraint WHERE conrelid = 'ai_usage'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%agent_reply%';
  EXECUTE format('ALTER TABLE ai_usage DROP CONSTRAINT %I', n);
  ALTER TABLE ai_usage ADD CONSTRAINT ai_usage_purpose_check CHECK (purpose IN ('agent_reply', 'simulation', 'extraction', 'classification', 'campaign_builder', 'workflow', 'transcription'));
END $$;
