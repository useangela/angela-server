-- An incident is unique per (workspace, environment, problem) — not per
-- (workspace, problem). Without environment in the key, the same reference in
-- test and production would collide on one row and overwrite each other.
alter table incidents drop constraint uq_incidents_dedupe;
alter table incidents add constraint uq_incidents_dedupe
  unique (workspace_id, environment, dedupe_key);
