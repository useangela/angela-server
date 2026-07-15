-- Fast ordering + paging for the Ledger list (newest first, per environment).
create index if not exists idx_le_ws_env_occurred
  on ledger_entries (workspace_id, environment, occurred_at desc);
-- Support the type facet without a scan.
create index if not exists idx_le_ws_env_type
  on ledger_entries (workspace_id, environment, entry_type);
