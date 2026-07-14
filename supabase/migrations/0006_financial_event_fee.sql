-- Processor fee in minor units, so the reconcile engine's amount comparator can
-- match a gross processor amount against a ledger entry booked net-of-fee
-- (the "fee_net" policy). Nullable: dormant until ingest/SDK populates it, at
-- which point the fee_net policy activates with no further schema change.
alter table financial_events
  add column fee_minor bigint;
