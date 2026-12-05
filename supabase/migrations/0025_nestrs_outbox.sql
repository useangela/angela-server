-- NestRS transactional outbox (nest_rs::seaorm::queue::OutboxMigration).
-- A job pushed inside a database transaction (e.g. the Stripe webhook enqueuing
-- normalization) is written here with the request's own writes, then filed on
-- SQS by the relay once the transaction commits — so a raw event is never
-- stored without its normalize job, nor a job sent for a rolled-back event.
-- Keep in step with the DDL in nest-rs-seaorm/src/queue/migration.rs.
create table if not exists public.nestrs_outbox (
  seq bigint generated always as identity primary key,
  queue text not null,
  job_id uuid not null unique,
  sealed text not null,
  unique_key text null,
  due_at timestamptz not null,
  written_at timestamptz not null default now(),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now()
);
create index if not exists nestrs_outbox_next on public.nestrs_outbox (next_attempt_at, seq);

alter table public.nestrs_outbox enable row level security;
