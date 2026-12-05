-- Comment replies (Facebook Page + Instagram): per-channel switches, keyword rules per post, and a log of every comment handled.
ALTER TABLE channels ADD COLUMN comments_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE channels ADD COLUMN comment_ai_reply boolean NOT NULL DEFAULT false;
GRANT UPDATE (comments_enabled, comment_ai_reply) ON channels TO microagent_app;

CREATE TABLE comment_rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id    uuid NOT NULL,
  name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  post_id       text,                                    -- NULL = every post of the channel
  post_label    text CHECK (post_label IS NULL OR char_length(post_label) <= 300),
  post_url      text,
  keywords      text[] NOT NULL CHECK (cardinality(keywords) BETWEEN 1 AND 20),
  match_mode    text NOT NULL DEFAULT 'contains' CHECK (match_mode IN ('contains', 'exact')),
  reply_public  text CHECK (reply_public IS NULL OR char_length(reply_public) BETWEEN 1 AND 500),   -- written under the comment
  dm_text       text CHECK (dm_text IS NULL OR char_length(dm_text) BETWEEN 1 AND 900),            -- private message to the commenter
  link_url      text CHECK (link_url IS NULL OR link_url ~ '^https?://'),                          -- appended to the private message
  active        boolean NOT NULL DEFAULT true,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE,
  CHECK (reply_public IS NOT NULL OR dm_text IS NOT NULL OR link_url IS NOT NULL)
);
CREATE INDEX comment_rules_channel_idx ON comment_rules (channel_id, active);

CREATE TABLE comment_events (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id           uuid NOT NULL,
  external_id          text NOT NULL,                    -- the platform's comment id: replays are ignored
  post_external_id     text,
  author_external_id   text,
  author_name          text,
  text                 text NOT NULL DEFAULT '',
  status               text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'replied', 'partial', 'failed', 'needs_review', 'skipped')),
  rule_id              uuid,
  by_ai                boolean NOT NULL DEFAULT false,
  public_status        text CHECK (public_status IN ('sent', 'failed')),
  dm_status            text CHECK (dm_status IN ('sent', 'failed')),
  reply_text           text,
  note                 text,
  error                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  handled_at           timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (channel_id, external_id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES channels (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX comment_events_channel_idx ON comment_events (channel_id, created_at DESC);
CREATE INDEX comment_events_author_idx ON comment_events (channel_id, author_external_id, rule_id);

ALTER TABLE comment_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE comment_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY comment_rules_app_all ON comment_rules FOR ALL TO microagent_app USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
CREATE POLICY comment_events_app_all ON comment_events FOR ALL TO microagent_app USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, DELETE ON comment_rules TO microagent_app;
GRANT UPDATE (name, post_id, post_label, post_url, keywords, match_mode, reply_public, dm_text, link_url, active, updated_at) ON comment_rules TO microagent_app;
GRANT SELECT, INSERT ON comment_events TO microagent_app;
GRANT UPDATE (status, rule_id, by_ai, public_status, dm_status, reply_text, note, error, handled_at) ON comment_events TO microagent_app;

-- Worker: comments whose handling was interrupted (server restart) are picked up again.
CREATE FUNCTION worker_pending_comments(p_limit integer, p_older_than_seconds integer)
RETURNS TABLE (tenant_id uuid, event_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT e.tenant_id, e.id FROM comment_events e JOIN tenants t ON t.id = e.tenant_id
  WHERE e.status = 'received' AND e.created_at < now() - make_interval(secs => p_older_than_seconds) AND e.created_at > now() - interval '2 days' AND t.status = 'active'
  ORDER BY e.created_at LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION worker_pending_comments(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION worker_pending_comments(integer, integer) TO microagent_app;
