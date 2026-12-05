-- NestRS's occurrence lock (`SeaOrmScheduleModule`): one row per claimed
-- occurrence of a `replicas = "one"` job, so the hourly reconcile and the daily
-- report fire once across worker replicas. Mirrors NestRS's
-- `ScheduleClaimsMigration`; the worker refuses to boot without it.
create table if not exists public.nestrs_schedule_claims (
  token      text        primary key,
  claimed_by text        not null,
  run        text        not null,
  claimed_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists nestrs_schedule_claims_expiry on public.nestrs_schedule_claims (expires_at);

alter table public.nestrs_schedule_claims enable row level security;
