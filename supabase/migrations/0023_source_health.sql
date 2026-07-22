-- Silent-source detection: per-source learned health state.
--
-- One row per (workspace, environment, source), upserted every reconcile sweep.
-- Doubles as the detector's state and the Integrations "Source health" board.
-- 'source' is a processor source (financial_events.source) or the synthetic
-- 'ledger' feed. Silence is learned adaptively from each source's cadence.

create table source_health (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  environment         text not null,
  source              text not null,               -- 'stripe' | 'custom' | … | 'ledger'
  side                text not null check (side in ('processor', 'ledger')),
  last_event_at       timestamptz,                 -- most recent received event (created_at)
  typical_gap_seconds numeric,                     -- learned cadence (90th-pct inter-event gap)
  event_count         integer not null default 0,  -- events over the lookback
  status              text not null default 'healthy' check (status in ('healthy', 'silent')),
  silent_since        timestamptz,
  notified_at         timestamptz,
  resolved_at         timestamptz,
  updated_at          timestamptz not null default now(),
  constraint uq_source_health unique (workspace_id, environment, source)
);
create index idx_source_health on source_health (workspace_id, environment, status);

grant all on source_health to service_role;
alter table source_health enable row level security;
create policy source_health_read on source_health
  for select using (workspace_id in (select auth_workspace_ids()));
grant select on source_health to authenticated;
