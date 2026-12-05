-- Which ledger CSV objects have been imported, at which version (ETag).
-- The worker consumes S3 ObjectCreated notifications (via SQS); a redelivered
-- notification for an object already imported at the same ETag is a no-op,
-- while re-uploading the file (new ETag) re-imports it.
create table if not exists public.ledger_imports (
  object_key   text primary key,
  etag         text        not null,
  workspace_id uuid        not null references public.workspaces(id) on delete cascade,
  environment  text        not null,
  batch_id     uuid        not null,
  inserted     integer     not null default 0,
  rejected     integer     not null default 0,
  imported_at  timestamptz not null default now()
);

alter table public.ledger_imports enable row level security;
-- Backend-only bookkeeping: no policies, so only the service role reads it.
