-- Fast keyset/offset paging + ordering for the Processor events list.
create index if not exists idx_fe_ws_occurred
  on financial_events (workspace_id, occurred_at desc);
-- Support the common filter facets without a full scan.
create index if not exists idx_fe_ws_type   on financial_events (workspace_id, event_type);
create index if not exists idx_fe_ws_status on financial_events (workspace_id, status);
