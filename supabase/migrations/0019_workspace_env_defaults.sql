-- New workspaces were created with NO environments: create_workspace() (0003)
-- predates environments (0010), and 0010 only backfilled the workspaces that
-- existed at migration time. So every workspace created since has an empty
-- Environment picker and can't create an API key. Fix both ends.

-- 1. Every new workspace ships with test + production (test is the default).
create or replace function create_workspace(p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare w_id uuid;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  insert into workspaces (name, owner_user_id) values (p_name, auth.uid()) returning id into w_id;
  insert into workspace_members (workspace_id, user_id, role) values (w_id, auth.uid(), 'owner');
  insert into workspace_environments (workspace_id, slug, name, is_default) values
    (w_id, 'test', 'Test', true),
    (w_id, 'production', 'Production', false);
  return w_id;
end $$;

-- 2. Backfill any workspace still missing its environments (idempotent).
insert into workspace_environments (workspace_id, slug, name, is_default)
  select id, 'test', 'Test', true from workspaces
  on conflict (workspace_id, slug) do nothing;
insert into workspace_environments (workspace_id, slug, name, is_default)
  select id, 'production', 'Production', false from workspaces
  on conflict (workspace_id, slug) do nothing;
