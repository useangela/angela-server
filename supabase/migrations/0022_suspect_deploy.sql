-- Suspect Deploy: deploy markers + persisted suspect detections.
--
-- Deploys are timestamped release markers (SDK / API / dashboard). The reconcile
-- sweep compares each incident type's rate before vs after each marker; a
-- material jump becomes a suspect_deploys row (notified once, dismissable).

create table deploys (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  environment   text not null,
  release       text not null,
  deployed_at   timestamptz not null default now(),
  source        text not null default 'api' check (source in ('sdk', 'api', 'dashboard')),
  created_by    uuid references auth.users(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index idx_deploys_ws_env on deploys (workspace_id, environment, deployed_at desc);

create table suspect_deploys (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  environment    text not null,
  deploy_id      uuid not null references deploys(id) on delete cascade,
  incident_type  text not null,
  before_rate    numeric not null,
  after_rate     numeric not null,
  incident_count integer not null,
  impact         jsonb not null default '[]',   -- [{ "currency": "usd", "minor": "412000" }]
  detected_at    timestamptz not null default now(),
  notified_at    timestamptz,
  status         text not null default 'open' check (status in ('open', 'dismissed')),
  constraint uq_suspect unique (workspace_id, deploy_id, incident_type)
);
create index idx_suspect_ws_env on suspect_deploys (workspace_id, environment, status);

-- Services use the service role (RLS bypassed); the dashboard reads via RLS.
grant all on deploys to service_role;
grant all on suspect_deploys to service_role;
alter table deploys enable row level security;
alter table suspect_deploys enable row level security;

create policy deploys_read on deploys
  for select using (workspace_id in (select auth_workspace_ids()));
create policy suspect_read on suspect_deploys
  for select using (workspace_id in (select auth_workspace_ids()));
grant select on deploys to authenticated;
grant select on suspect_deploys to authenticated;
