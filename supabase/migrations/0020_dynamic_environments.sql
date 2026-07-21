-- Sentry-style environments: free-form, per-event, auto-discovered.
--
-- Environments stop being a hand-seeded set on the API key and become a tag the
-- SDK sends per event. Ingest resolves + validates it and upserts the registry
-- (workspace_environments) on first sighting, so reconcile and the merchant UI —
-- which already read that table — need no change. This migration stops seeding,
-- widens the columns to match, and backfills the registry from existing data.

-- 1. Stop seeding. New workspaces start with an empty registry that fills as
--    events arrive (0019 seeded test+production here — drop that).
create or replace function create_workspace(p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare w_id uuid;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  insert into workspaces (name, owner_user_id) values (p_name, auth.uid()) returning id into w_id;
  insert into workspace_members (workspace_id, user_id, role) values (w_id, auth.uid(), 'owner');
  return w_id;
end $$;

-- 2. Sentry lets you hide an environment but never delete it (history keeps
--    referencing it). Default visible.
alter table workspace_environments add column if not exists hidden boolean not null default false;

-- 3. Environment on the run row itself. Today it's only smuggled into
--    trigger_key (…:<env>); this makes per-env run history queryable.
alter table reconciliation_runs add column if not exists environment text;

-- 4. env_slug becomes an OPTIONAL per-key default, not a forced stamp. Keys
--    created from the UI no longer pick one (the event carries it).
alter table api_keys alter column env_slug drop not null;
alter table api_keys alter column env_slug drop default;

-- 5. Environment is part of an entity's IDENTITY, not just a tag. The natural
--    keys dedupe on (workspace, source, [type,] external_id) — so the SAME
--    external_id in two environments collapses to one row, the later env
--    silently overwriting the earlier and breaking isolation. Add environment to
--    each upserted table's natural key. (ledger_entries is insert-only — no key.)
alter table financial_events drop constraint uq_financial_events_natural;
alter table financial_events add constraint uq_financial_events_natural
  unique (workspace_id, source, event_type, external_id, environment);
alter table subscriptions drop constraint uq_subscriptions_natural;
alter table subscriptions add constraint uq_subscriptions_natural
  unique (workspace_id, source, external_id, environment);
alter table payouts drop constraint uq_payouts_natural;
alter table payouts add constraint uq_payouts_natural
  unique (workspace_id, source, external_id, environment);

-- 6. Backfill the registry from data that predates the ingest upsert. Union the
--    env-bearing tables; the unique (workspace_id, slug) constraint dedups.
insert into workspace_environments (workspace_id, slug, name)
  select distinct workspace_id, environment, environment
  from (
    select workspace_id, environment from financial_events
    union select workspace_id, environment from ledger_entries
    union select workspace_id, environment from incidents
    union select workspace_id, environment from payouts
    union select workspace_id, environment from client_events
  ) s
  where environment is not null and environment <> ''
  on conflict (workspace_id, slug) do nothing;
