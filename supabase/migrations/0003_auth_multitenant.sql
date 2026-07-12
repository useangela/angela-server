-- ===========================================================================
-- Multi-tenant auth: link workspaces to Supabase Auth users, add merchant
-- onboarding + Stripe Connect, and enable RLS so a logged-in merchant sees only
-- their own data. The pipeline (Lambdas/runners) uses the service_role key,
-- which has BYPASSRLS, so it is unaffected by these policies.
-- ===========================================================================

-- Workspace = a merchant org.
alter table workspaces
  add column owner_user_id     uuid references auth.users(id) on delete set null,
  add column onboarding_status text not null default 'created', -- created | stripe_connected | active
  add column stripe_account_id text;  -- convenience mirror of the active connection

create type membership_role as enum ('owner', 'admin', 'member');

create table workspace_members (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  role         membership_role not null default 'owner',
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index idx_members_user on workspace_members (user_id);

-- A merchant's connected Stripe account (Stripe Connect).
create table stripe_connections (
  id                uuid primary key default gen_random_uuid(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  stripe_account_id text not null,          -- acct_...
  scope             text,
  livemode          boolean not null default false,
  status            text not null default 'connected', -- connected | revoked
  connected_at      timestamptz not null default now(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (workspace_id, stripe_account_id)
);
create index idx_stripe_conn_acct on stripe_connections (stripe_account_id);
create trigger trg_stripe_conn_updated
  before update on stripe_connections for each row execute function set_updated_at();

-- Workspaces the current user belongs to (security definer => no RLS recursion).
create or replace function auth_workspace_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select workspace_id from workspace_members where user_id = auth.uid()
$$;

-- Atomically create a workspace owned by the current user.
create or replace function create_workspace(p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare w_id uuid;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  insert into workspaces (name, owner_user_id) values (p_name, auth.uid()) returning id into w_id;
  insert into workspace_members (workspace_id, user_id, role) values (w_id, auth.uid(), 'owner');
  return w_id;
end $$;

-- ---- RLS -----------------------------------------------------------------
alter table workspaces          enable row level security;
alter table workspace_members   enable row level security;
alter table stripe_connections  enable row level security;
alter table raw_events          enable row level security;
alter table financial_events    enable row level security;
alter table ledger_entries      enable row level security;
alter table incidents           enable row level security;
alter table reconciliation_runs enable row level security;

create policy ws_read   on workspaces         for select using (id in (select auth_workspace_ids()));
create policy ws_update on workspaces         for update using (id in (select auth_workspace_ids()));
create policy mem_read  on workspace_members  for select using (user_id = auth.uid() or workspace_id in (select auth_workspace_ids()));
create policy conn_read on stripe_connections for select using (workspace_id in (select auth_workspace_ids()));
create policy re_read   on raw_events         for select using (workspace_id in (select auth_workspace_ids()));
create policy fe_read   on financial_events   for select using (workspace_id in (select auth_workspace_ids()));
create policy le_read   on ledger_entries     for select using (workspace_id in (select auth_workspace_ids()));
create policy inc_read  on incidents          for select using (workspace_id in (select auth_workspace_ids()));
create policy run_read  on reconciliation_runs for select using (workspace_id in (select auth_workspace_ids()));

-- API roles: authenticated reads its own rows (filtered by the policies above).
grant usage on schema public to anon, authenticated;
grant select on all tables in schema public to authenticated;
grant execute on function create_workspace(text) to authenticated;
grant execute on function auth_workspace_ids() to authenticated, anon;
