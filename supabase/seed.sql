-- v1 hardcoded single workspace. WORKSPACE_ID in .env must match this id.
insert into workspaces (id, name)
values ('00000000-0000-0000-0000-000000000001', 'default')
on conflict (id) do nothing;

-- Private bucket for ledger CSV uploads (ledger-import reads from here).
insert into storage.buckets (id, name, public)
values ('ledger-uploads', 'ledger-uploads', false)
on conflict (id) do nothing;
