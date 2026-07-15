-- Exactly one owner per workspace, enforced by the database.
--
-- The owner is established when the workspace is created and is never assignable
-- afterwards: not by invite, not by user creation, not by a crafted POST. A
-- partial unique index makes a second owner impossible regardless of the caller,
-- which is stronger than any check in application code.
create unique index if not exists uq_one_owner_per_workspace
  on workspace_members (workspace_id)
  where role = 'owner';
