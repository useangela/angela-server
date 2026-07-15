-- 0007 added api_keys.kind, but `authenticated` only holds a COLUMN-SCOPED select
-- grant (0004, which deliberately excludes key_hash). A new column is therefore
-- unreadable by the dashboard, and the query fails silently -> "No keys yet".
-- Grant the new column explicitly. key_hash stays excluded.
grant select (kind) on api_keys to authenticated;
