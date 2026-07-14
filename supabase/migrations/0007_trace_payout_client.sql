-- End-to-end tracing (frontend → processor → ledger → db), payout capture, and
-- browser client-events. All additive and optional.

-- 1. Correlation id threaded through every record of one transaction's journey.
alter table financial_events add column trace_id text;
alter table financial_events add column payout_id text;   -- links a txn to its payout
alter table ledger_entries   add column trace_id text;
create index idx_fe_trace  on financial_events (workspace_id, trace_id);
create index idx_le_trace  on ledger_entries   (workspace_id, trace_id);
create index idx_fe_payout on financial_events (workspace_id, payout_id);

-- 2. Payouts (processor → bank). Captured now; the payout-reconciliation rule
--    (payout total vs sum of its transactions) is a follow-up.
create table payouts (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id),
  source        text not null default 'stripe',
  external_id   text not null,        -- po_...
  amount_minor  bigint not null,
  currency      text not null,
  status        text,
  trace_id      text,
  arrival_at    timestamptz,          -- expected/actual arrival in the bank
  occurred_at   timestamptz not null,
  raw_event_id  uuid references raw_events(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint uq_payouts_natural unique (workspace_id, source, external_id)
);
create index idx_payouts_trace on payouts (workspace_id, trace_id);
create trigger trg_payouts_updated before update on payouts
  for each row execute function set_updated_at();

-- 3. Browser breadcrumbs from the frontend SDK, authenticated by a publishable
--    key. Joined to backend records by trace_id.
create table client_events (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id),
  trace_id      text not null,
  name          text not null,        -- checkout_started, redirect_to_processor, client_confirmed, ...
  reference     text,
  data          jsonb not null default '{}',
  occurred_at   timestamptz not null default now(),
  created_at    timestamptz not null default now()
);
create index idx_client_events_trace on client_events (workspace_id, trace_id, occurred_at);

-- 4. Per-workspace config: payout reconciliation is OFF by default.
alter table workspaces add column payout_reconciliation boolean not null default false;

-- 5. Publishable-key kind on api_keys (secret keys ingest; publishable keys only
--    write client events). Existing rows are secret.
alter table api_keys add column kind text not null default 'secret'
  check (kind in ('secret', 'publishable'));

-- Grants: service_role (backend, bypasses RLS but needs privileges) + read for
-- dashboard users.
grant all on payouts, client_events to service_role;
alter table payouts       enable row level security;
alter table client_events enable row level security;
create policy payouts_read       on payouts       for select using (workspace_id in (select auth_workspace_ids()));
create policy client_events_read on client_events for select using (workspace_id in (select auth_workspace_ids()));
grant select on payouts, client_events to authenticated;
