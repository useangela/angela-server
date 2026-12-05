-- SDK ingest keys. Server-side secret keys (ag_sk_live_/test_) — only the SHA-256
-- hash is stored, never the plaintext.
create table api_keys (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  environment    text not null default 'test' check (environment in ('live', 'test')),
  name           text,
  key_prefix     text not null,             -- indexed lookup fragment (ag_sk_live_XXXXXXX)
  key_hash       text not null unique,       -- sha-256 hex of the full key
  masked_display text not null,
  scopes         text[] not null default '{ingest:write}',
  created_by     uuid references auth.users(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  last_used_at   timestamptz,
  revoked_at     timestamptz,
  status         text not null default 'active' check (status in ('active', 'revoked'))
);
create index idx_api_keys_prefix on api_keys (key_prefix);
create index idx_api_keys_ws on api_keys (workspace_id) where status = 'active';
create trigger trg_api_keys_updated
  before update on api_keys for each row execute function set_updated_at();

alter table api_keys enable row level security;
-- Members may read their workspace's keys...
create policy apikeys_read on api_keys for select using (workspace_id in (select auth_workspace_ids()));

-- ...but never the secret hash: grant column-level select excluding key_hash.
grant select (id, workspace_id, environment, name, key_prefix, masked_display, scopes,
              created_by, created_at, last_used_at, revoked_at, status)
  on api_keys to authenticated;
