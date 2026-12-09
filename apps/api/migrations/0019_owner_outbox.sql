-- Messages the business typed on its own phone to someone who has NOT written to the channel yet.
-- They are kept for a short time ONLY so that, when that person answers, the AI employee knows what was already said to them
-- (otherwise it greets them as a stranger and contradicts the owner). Text only; deleted after 14 days or once imported.
CREATE TABLE owner_outbox (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id          uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  contact_external_id text NOT NULL,
  external_id         text NOT NULL,
  body                text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 8000),
  sent_at             timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_id, external_id)
);
CREATE INDEX owner_outbox_lookup_idx ON owner_outbox (channel_id, contact_external_id, sent_at);
CREATE INDEX owner_outbox_age_idx ON owner_outbox (created_at);

ALTER TABLE owner_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_outbox_app_all ON owner_outbox FOR ALL TO microagent_app USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, DELETE ON owner_outbox TO microagent_app;

CREATE FUNCTION worker_purge_owner_outbox() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH d AS (DELETE FROM owner_outbox WHERE created_at < now() - interval '14 days' RETURNING 1) SELECT count(*)::int FROM d
$$;
REVOKE ALL ON FUNCTION worker_purge_owner_outbox() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_purge_owner_outbox() TO microagent_app;
