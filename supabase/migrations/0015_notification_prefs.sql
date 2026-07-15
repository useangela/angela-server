-- Per-user notification preferences, per workspace.
--
-- Notifications are personal: two people in the same workspace can want
-- different things, so this keys on (workspace_id, user_id) rather than living
-- on the workspace. Default OFF — we don't email people who never asked.
create table notification_prefs (
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  user_id        uuid not null references auth.users(id) on delete cascade,
  incident_email boolean not null default false,  -- email when a new incident is detected
  daily_report   boolean not null default false,  -- daily reconciliation PDF
  updated_at     timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

alter table notification_prefs enable row level security;
grant all on notification_prefs to service_role;
grant select on notification_prefs to authenticated;

-- You can only ever read your own preferences.
create policy np_read on notification_prefs
  for select using (user_id = auth.uid());

-- Recipient lookup for the report/incident senders.
create index idx_np_daily on notification_prefs (workspace_id) where daily_report;
create index idx_np_incident on notification_prefs (workspace_id) where incident_email;
