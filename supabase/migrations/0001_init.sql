-- ===========================================================================
-- fin-integrity-mvp — core schema
-- Money is ALWAYS integer minor units (amount_minor BIGINT) + lowercase
-- currency. Never floats. Every tenant table carries workspace_id
-- (v1 hardcodes one row; column exists for forward-compat). No RLS in v1 —
-- Lambdas/runners use the service-role key server-side.
-- ===========================================================================

create extension if not exists pgcrypto;

-- Shared updated_at trigger ------------------------------------------------
create or replace function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

-- Enums --------------------------------------------------------------------
create type financial_event_type as enum ('payment', 'refund');
create type financial_event_status as enum (
  'pending', 'succeeded', 'failed', 'refunded', 'partially_refunded', 'canceled'
);
create type ledger_entry_type as enum ('payment', 'refund');
create type reconciliation_run_status as enum ('running', 'succeeded', 'failed');
create type incident_type as enum (
  'payment_missing_ledger',
  'duplicate_ledger',
  'missing_refund',
  'amount_mismatch',
  'currency_mismatch'
);
create type incident_severity as enum ('low', 'medium', 'high', 'critical');
create type incident_status as enum ('open', 'resolved', 'reopened', 'ignored');

-- workspaces ---------------------------------------------------------------
create table workspaces (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create trigger trg_workspaces_updated
  before update on workspaces for each row execute function set_updated_at();

-- raw_events (immutable Stripe payload archive) ----------------------------
create table raw_events (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id),
  source          text not null default 'stripe',
  stripe_event_id text not null,
  event_type      text not null,          -- raw Stripe type e.g. 'charge.succeeded'
  api_version     text,
  payload         jsonb not null,
  received_at     timestamptz not null default now(),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint uq_raw_events_source_event
    unique (workspace_id, source, stripe_event_id)  -- ingest idempotency
);
create index idx_raw_events_workspace_type on raw_events (workspace_id, event_type);
create index idx_raw_events_received_at     on raw_events (received_at);
create trigger trg_raw_events_updated
  before update on raw_events for each row execute function set_updated_at();

-- financial_events (canonical normalized money movement) -------------------
create table financial_events (
  id                 uuid primary key default gen_random_uuid(),
  workspace_id       uuid not null references workspaces(id),
  source             text not null default 'stripe',
  event_type         financial_event_type not null,
  external_id        text not null,       -- ch_.../pi_.../re_...
  parent_external_id text,                -- for refunds: the refunded charge
  amount_minor       bigint not null,     -- positive; direction via event_type
  currency           text not null,       -- iso-4217 lowercase
  status             financial_event_status not null,
  occurred_at        timestamptz not null,
  reconciled_at      timestamptz,         -- set when matched clean by reconcile
  raw_event_id       uuid references raw_events(id),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint uq_financial_events_natural
    unique (workspace_id, source, event_type, external_id)  -- normalize upsert key
);
create index idx_fe_match       on financial_events (workspace_id, external_id);
create index idx_fe_parent      on financial_events (workspace_id, parent_external_id)
  where parent_external_id is not null;
create index idx_fe_occurred_at on financial_events (workspace_id, occurred_at);
create index idx_fe_unreconciled on financial_events (workspace_id, reconciled_at)
  where reconciled_at is null;
create trigger trg_financial_events_updated
  before update on financial_events for each row execute function set_updated_at();

-- ledger_entries (parsed internal ledger CSV) ------------------------------
-- No UNIQUE on external_ref: duplicates are exactly what Rule 2 detects.
create table ledger_entries (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id),
  external_ref    text not null,          -- Stripe id as recorded by finance
  entry_type      ledger_entry_type not null,
  amount_minor    bigint not null,
  currency        text not null,
  occurred_at     timestamptz not null,
  import_batch_id uuid,
  source_filename text,
  source_row_num  integer,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
-- Idempotent re-import: re-uploading a file (by name) upserts into the same row
-- slots. In-file duplicates are preserved (distinct source_row_num) so Rule 2
-- (duplicate_ledger) can still fire. Use a unique filename per import cycle.
create unique index uq_ledger_file_row
  on ledger_entries (workspace_id, source_filename, source_row_num);
create index idx_ledger_match    on ledger_entries (workspace_id, external_ref);
create index idx_ledger_type_ref on ledger_entries (workspace_id, entry_type, external_ref);
create trigger trg_ledger_entries_updated
  before update on ledger_entries for each row execute function set_updated_at();

-- reconciliation_runs (batch audit + run-level idempotency) ----------------
create table reconciliation_runs (
  id                       uuid primary key default gen_random_uuid(),
  workspace_id             uuid not null references workspaces(id),
  status                   reconciliation_run_status not null default 'running',
  window_start             timestamptz,
  window_end               timestamptz,
  started_at               timestamptz not null default now(),
  finished_at              timestamptz,
  financial_events_scanned integer not null default 0,
  ledger_entries_scanned   integer not null default 0,
  incidents_created        integer not null default 0,
  incidents_reopened       integer not null default 0,
  incidents_resolved       integer not null default 0,
  error_message            text,
  trigger_key              text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  constraint uq_recon_trigger unique (workspace_id, trigger_key)
);
create index idx_recon_workspace_started on reconciliation_runs (workspace_id, started_at desc);
create trigger trg_recon_runs_updated
  before update on reconciliation_runs for each row execute function set_updated_at();

-- incidents (detected mismatches) ------------------------------------------
create table incidents (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces(id),
  type                incident_type not null,
  severity            incident_severity not null default 'medium',
  status              incident_status not null default 'open',
  financial_event_id  uuid references financial_events(id),
  ledger_entry_id     uuid references ledger_entries(id),
  subject_external_id text,
  evidence            jsonb not null default '{}'::jsonb,
  dedupe_key          text not null,      -- stable per-problem key
  first_run_id        uuid references reconciliation_runs(id),
  last_seen_run_id    uuid references reconciliation_runs(id),
  resolved_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint uq_incidents_dedupe unique (workspace_id, dedupe_key)
);
create index idx_incidents_status on incidents (workspace_id, status, severity);
create index idx_incidents_type   on incidents (workspace_id, type);
create index idx_incidents_fe     on incidents (financial_event_id);
create index idx_incidents_ledger on incidents (ledger_entry_id);
create trigger trg_incidents_updated
  before update on incidents for each row execute function set_updated_at();
