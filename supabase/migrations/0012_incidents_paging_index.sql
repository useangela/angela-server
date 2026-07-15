-- Fast ordering + paging for the Incidents list (newest first, per environment).
create index if not exists idx_inc_ws_env_created
  on incidents (workspace_id, environment, created_at desc);
-- Support the disposition facet without a scan.
create index if not exists idx_inc_ws_env_disposition
  on incidents (workspace_id, environment, disposition);
