-- v1 hardcoded single workspace. WORKSPACE_ID in .env must match this id.
insert into workspaces (id, name)
values ('00000000-0000-0000-0000-000000000001', 'default')
on conflict (id) do nothing;
