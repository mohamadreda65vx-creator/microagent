-- Follow-ups: a message the platform sends to a customer LATER (set by a person or by the AI employee).
--   at_time        : send at a fixed moment (run_at).
--   after_silence  : send when the customer has been quiet for delay_minutes since THEIR last message.
-- max_sends > 1 repeats every interval_hours, and stops as soon as the customer answers or the limit is reached.
CREATE TABLE followups (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id      uuid NOT NULL,
  conversation_id uuid NOT NULL,
  contact_id      uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  source          text NOT NULL CHECK (source IN ('ai', 'person')),
  mode            text NOT NULL CHECK (mode IN ('at_time', 'after_silence')),
  run_at          timestamptz,
  delay_minutes   integer CHECK (delay_minutes BETWEEN 5 AND 43200),
  max_sends       integer NOT NULL DEFAULT 1 CHECK (max_sends BETWEEN 1 AND 5),
  interval_hours  integer NOT NULL DEFAULT 24 CHECK (interval_hours BETWEEN 1 AND 168),
  message         text CHECK (message IS NULL OR char_length(message) BETWEEN 1 AND 1000),   -- NULL: the AI employee writes it when it is due
  note            text CHECK (note IS NULL OR char_length(note) <= 300),
  status          text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled', 'stopped')),
  stop_reason     text,
  sends_done      integer NOT NULL DEFAULT 0,
  next_run_at     timestamptz NOT NULL,
  last_sent_at    timestamptz,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, channel_id, conversation_id) REFERENCES conversations (tenant_id, channel_id, id) ON DELETE CASCADE,
  CHECK (mode <> 'at_time' OR run_at IS NOT NULL),
  CHECK (mode <> 'after_silence' OR delay_minutes IS NOT NULL)
);
CREATE INDEX followups_due_idx ON followups (next_run_at) WHERE status = 'scheduled';
CREATE INDEX followups_conv_idx ON followups (conversation_id, created_at DESC);
CREATE INDEX followups_tenant_idx ON followups (tenant_id, status, next_run_at);

ALTER TABLE followups ENABLE ROW LEVEL SECURITY;
CREATE POLICY followups_app_all ON followups FOR ALL TO microagent_app USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT ON followups TO microagent_app;
GRANT UPDATE (status, stop_reason, sends_done, next_run_at, last_sent_at) ON followups TO microagent_app;

CREATE FUNCTION worker_due_followups(p_limit integer)
RETURNS TABLE (tenant_id uuid, followup_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT f.tenant_id, f.id FROM followups f JOIN tenants t ON t.id = f.tenant_id
  WHERE f.status = 'scheduled' AND f.next_run_at <= now() AND t.status = 'active'
  ORDER BY f.next_run_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_due_followups(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_due_followups(integer) TO microagent_app;
