-- 0017 added `dispute` to financial_event_type but not the statuses a dispute
-- actually carries, so every dispute was rejected at insert with
--   invalid input value for enum financial_event_status: "lost"
-- The engine's dispute rules are pure functions and never touch these enums, so
-- the unit tests passed while no dispute could ever reach the table.
--
-- Only `lost` is settled money-out (see isSettled in services/reconcile).

alter type financial_event_status add value if not exists 'needs_response';
alter type financial_event_status add value if not exists 'under_review';
alter type financial_event_status add value if not exists 'won';
alter type financial_event_status add value if not exists 'lost';
