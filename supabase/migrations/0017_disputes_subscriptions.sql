-- Disputes and subscriptions.
--
-- Disputes are modelled as a financial event type, not their own table: a
-- dispute is money leaving against a specific payment — structurally the same
-- shape as a refund — so it inherits matching, the reference join, amount and
-- currency comparison, the evidence trail and the flow graph for free.
--
-- Subscriptions ARE their own table, because they are not money movement: they
-- are the container a charge is supposed to arrive in. Their reconciliation
-- value is detecting the charge that never happened.

alter type financial_event_type add value if not exists 'dispute';
alter type ledger_entry_type   add value if not exists 'dispute';
alter type incident_type add value if not exists 'missing_dispute';
alter type incident_type add value if not exists 'missing_subscription_charge';

create table subscriptions (
  id                   uuid primary key default gen_random_uuid(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  environment          text not null default 'test',
  source               text not null default 'stripe',
  external_id          text not null,          -- sub_...
  status               text not null,          -- active | past_due | canceled | paused | trialing
  interval             text,                   -- day | week | month | year
  amount_minor         bigint not null,
  currency             text not null,
  current_period_start timestamptz,
  current_period_end   timestamptz,            -- the charge is expected by here
  trace_id             text,
  occurred_at          timestamptz not null default now(),
  raw_event_id         uuid references raw_events(id),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint uq_subscriptions_natural unique (workspace_id, source, external_id)
);
create index idx_subs_ws_env on subscriptions (workspace_id, environment, status);
create index idx_subs_period on subscriptions (workspace_id, environment, current_period_end);
create trigger trg_subscriptions_updated before update on subscriptions
  for each row execute function set_updated_at();

-- Which subscription a charge belongs to (null for one-off payments).
alter table financial_events add column subscription_id text;
create index idx_fe_subscription on financial_events (workspace_id, environment, subscription_id);

grant all on subscriptions to service_role;
alter table subscriptions enable row level security;
grant select on subscriptions to authenticated;
-- Same environment gate as every other data table.
create policy subs_read on subscriptions for select
  using (workspace_id in (select auth_workspace_ids()) and auth_can_env(workspace_id, environment));
