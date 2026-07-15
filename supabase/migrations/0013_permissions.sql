-- Permissions: role-based capabilities + per-member environment access.
--
-- Enforcement lives in RLS, not the UI. Hiding the environment switcher would be
-- theatre: the active environment comes from a cookie, so a restricted user could
-- simply set it to "production" and read real money. The policies below make that
-- impossible regardless of what the client sends.

-- Read-only role. (owner/admin/member already exist.)
alter type membership_role add value if not exists 'viewer';

-- Which environments a member may see. NO ROWS = all environments, so existing
-- members keep working and the common case needs no configuration.
create table member_environments (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  env_slug     text not null,
  created_at   timestamptz not null default now(),
  primary key (workspace_id, user_id, env_slug)
);

alter table member_environments enable row level security;
grant all on member_environments to service_role;
grant select on member_environments to authenticated;
create policy me_read on member_environments
  for select using (workspace_id in (select auth_workspace_ids()));

-- security definer: must read membership rows the caller may not select directly,
-- and must not be subvertible by the caller's own RLS context.
create or replace function auth_can_env(ws uuid, env text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    -- unrestricted member (no allowlist rows) ...
    not exists (
      select 1 from member_environments me
      where me.workspace_id = ws and me.user_id = auth.uid()
    )
    -- ... or this environment is explicitly allowed.
    or exists (
      select 1 from member_environments me
      where me.workspace_id = ws and me.user_id = auth.uid() and me.env_slug = env
    );
$$;

create or replace function auth_role(ws uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role::text from workspace_members
  where workspace_id = ws and user_id = auth.uid();
$$;

grant execute on function auth_can_env(uuid, text) to authenticated;
grant execute on function auth_role(uuid) to authenticated;

-- Re-scope every environment-bearing table to the member's allowed environments.
drop policy if exists fe_read on financial_events;
create policy fe_read on financial_events for select
  using (workspace_id in (select auth_workspace_ids()) and auth_can_env(workspace_id, environment));

drop policy if exists le_read on ledger_entries;
create policy le_read on ledger_entries for select
  using (workspace_id in (select auth_workspace_ids()) and auth_can_env(workspace_id, environment));

drop policy if exists inc_read on incidents;
create policy inc_read on incidents for select
  using (workspace_id in (select auth_workspace_ids()) and auth_can_env(workspace_id, environment));

drop policy if exists payouts_read on payouts;
create policy payouts_read on payouts for select
  using (workspace_id in (select auth_workspace_ids()) and auth_can_env(workspace_id, environment));

drop policy if exists client_events_read on client_events;
create policy client_events_read on client_events for select
  using (workspace_id in (select auth_workspace_ids()) and auth_can_env(workspace_id, environment));

-- Dispositions are a write: viewers may not triage, and only within their envs.
drop policy if exists inc_update on incidents;
create policy inc_update on incidents for update
  using (
    workspace_id in (select auth_workspace_ids())
    and auth_can_env(workspace_id, environment)
    and auth_role(workspace_id) in ('owner', 'admin', 'member')
  )
  with check (
    workspace_id in (select auth_workspace_ids())
    and auth_can_env(workspace_id, environment)
    and auth_role(workspace_id) in ('owner', 'admin', 'member')
  );

-- API keys are the crown jewels: only owners/admins may even list them.
drop policy if exists apikeys_read on api_keys;
create policy apikeys_read on api_keys for select
  using (
    workspace_id in (select auth_workspace_ids())
    and auth_role(workspace_id) in ('owner', 'admin')
  );
