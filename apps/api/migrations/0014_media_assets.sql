-- Media library: images and files the business uploads so its AI employees can send them to customers in chat.
CREATE TABLE media_assets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  employee_id uuid,                                   -- NULL = available to every AI employee of the company
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),  -- tells the AI when to send it
  filename    text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 200),
  mime        text NOT NULL,
  size        integer NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  data        bytea NOT NULL,
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, employee_id) REFERENCES ai_employees (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX media_assets_tenant_idx ON media_assets (tenant_id, created_at DESC);

ALTER TABLE media_assets ENABLE ROW LEVEL SECURITY;
CREATE POLICY media_assets_app_all ON media_assets FOR ALL TO microagent_app USING (tenant_id = app_current_tenant()) WITH CHECK (tenant_id = app_current_tenant());
GRANT SELECT, INSERT, DELETE ON media_assets TO microagent_app;
GRANT UPDATE (name, description, employee_id) ON media_assets TO microagent_app;
