-- Analyst dispositions on incidents: the supervised ground-truth signal that
-- lets us measure reconciliation quality (precision/recall) and, later, tune or
-- generate detection mechanisms against real labels instead of a proxy.
--
-- Note: incident_status ('open'/'resolved'/'reopened'/'ignored') is machine-set
-- (the engine auto-resolves entities that stop triggering), so it is NOT a human
-- label. disposition is set only by a person and is never overwritten by the
-- reconcile loop.

create type incident_disposition as enum (
  'unreviewed',      -- default; not yet triaged
  'true_positive',   -- a real discrepancy
  'false_positive',  -- not a real problem (e.g. fee-net booking, FX rounding)
  'duplicate',       -- same underlying issue as another incident
  'wont_fix'         -- real but intentionally accepted
);

alter table incidents
  add column disposition       incident_disposition not null default 'unreviewed',
  add column disposed_by        uuid references auth.users(id),
  add column disposed_at        timestamptz,
  add column disposition_note   text;

create index idx_incidents_disposition on incidents (workspace_id, disposition);

-- Let workspace members set a disposition from the dashboard. Column-scoped:
-- users may update ONLY the disposition fields, never severity/status/evidence.
grant update (disposition, disposed_by, disposed_at, disposition_note)
  on incidents to authenticated;

create policy inc_update on incidents
  for update using (workspace_id in (select auth_workspace_ids()))
  with check (workspace_id in (select auth_workspace_ids()));
