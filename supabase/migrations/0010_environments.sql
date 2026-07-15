-- Per-workspace environments (test / demo / production / custom).
--
-- Model: an environment is a property of the API KEY. A key writes into exactly
-- one environment, and ingest stamps every record with it — so test traffic can
-- never reconcile against production. The key STRING keeps its fixed-length
-- test|live mode (fi_sk_test_… / fi_sk_live_…) so the 18-char prefix lookup is
-- unaffected; env_slug is the richer, workspace-defined dimension.

create table workspace_environments (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  slug          text not null,          -- 'test' | 'demo' | 'production' | custom
  name          text not null,
  is_default    boolean not null default false,
  created_at    timestamptz not null default now(),
  constraint uq_ws_env unique (workspace_id, slug)
);

-- Every existing workspace gets test + production out of the box.
insert into workspace_environments (workspace_id, slug, name, is_default)
  select id, 'test', 'Test', true from workspaces
  on conflict (workspace_id, slug) do nothing;
insert into workspace_environments (workspace_id, slug, name, is_default)
  select id, 'production', 'Production', false from workspaces
  on conflict (workspace_id, slug) do nothing;

-- Which environment a key writes into.
alter table api_keys add column env_slug text not null default 'test';

-- Stamp every record with its environment. Existing rows are test data.
alter table financial_events add column environment text not null default 'test';
alter table ledger_entries   add column environment text not null default 'test';
alter table incidents        add column environment text not null default 'test';
alter table payouts          add column environment text not null default 'test';
alter table client_events    add column environment text not null default 'test';

create index idx_fe_env  on financial_events (workspace_id, environment, occurred_at desc);
create index idx_le_env  on ledger_entries   (workspace_id, environment);
create index idx_inc_env on incidents        (workspace_id, environment, status);
create index idx_po_env  on payouts          (workspace_id, environment);
create index idx_ce_env  on client_events    (workspace_id, environment);

grant all on workspace_environments to service_role;
alter table workspace_environments enable row level security;
create policy ws_env_read on workspace_environments
  for select using (workspace_id in (select auth_workspace_ids()));
grant select on workspace_environments to authenticated;

-- api_keys has a COLUMN-SCOPED select grant (0004) — a new column is invisible
-- to the dashboard unless granted explicitly.
grant select (env_slug) on api_keys to authenticated;
