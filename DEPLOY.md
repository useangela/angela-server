# Deploying angela

Infrastructure is [SST v3](https://sst.dev), all AWS, region **eu-west-1**, defined in
[`sst.config.ts`](./sst.config.ts). The backend is two containers built from one
[`Dockerfile`](./Dockerfile) (Rust on [NestRS](https://nestrs.dev)); the database is
**Supabase** (external, managed), which the containers reach as plain Postgres.

## What gets created

| Resource | Serves | How |
| --- | --- | --- |
| `Web` (Next.js/OpenNext) | the dashboard | CloudFront + Lambda |
| `Api` (ECS service, image target `api`) | `/v1/events`, `/v1/client-events`, `/v1/deploys`, `/webhooks/stripe` | load balancer → port 8080, health `/health/ready` |
| `Worker` (ECS service, image target `worker`) | normalization, ledger imports, hourly reconcile, daily report | consumes SQS; schedules claimed in Postgres |
| `NormalizeQueue` + `NormalizeDlq` | webhook → normalize jobs | the API pushes through a transactional outbox |
| `LedgerUploads` (S3) + `LedgerUploadsQueue` + `LedgerUploadsDlq` | ledger CSV uploads | S3 `ObjectCreated` (`*.csv`) → SQS → worker |
| `Vpc` + `Cluster` | the network the services run in | private subnets, one EC2 NAT instance |

### Resource naming & environments

The **stage** is the environment boundary. Deploying `--stage prod` names every physical
resource `angela-prod-*`, queues included; the binaries find their queues through
`ANGELA_SQS__QUEUE_PREFIX`, so a `--stage staging` in the same account never collides.

Each stage wants its **own EU Supabase project** (separate database).

### Scheduling

The hourly reconcile and the 08:00 UTC daily report are cron jobs inside the worker
(`replicas = "one"`): every replica runs the scheduler, and each occurrence is claimed in the
`nestrs_schedule_claims` table so it fires exactly once. Scaling the worker never doubles a
sweep, and losing a replica never skips one.

## Prerequisites

1. **AWS credentials** for an account/role that can deploy to `eu-west-1`, and Docker
   (SST builds the images).
2. A **Supabase project in an EU region** for this stage.
3. `pnpm install` (installs `sst` for the dashboard and the deploy), Node 20+.

## One-time per stage: set secrets

```sh
pnpm sst secret set DatabaseUrl            "postgres://postgres.<ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=require" --stage prod
pnpm sst secret set SupabaseUrl            https://<ref>.supabase.co   --stage prod
pnpm sst secret set SupabasePublishableKey sb_publishable_...          --stage prod
pnpm sst secret set SupabaseSecretKey      sb_secret_...               --stage prod
pnpm sst secret set StripeWebhookSecret    whsec_...                   --stage prod
```

`DatabaseUrl` is **Supabase → Connect → Session pooler** (port 5432; the transaction pooler on
6543 does not keep the session state a transaction needs). The two Supabase keys are used by
the dashboard only.

Optional (leave unset to disable):

```sh
pnpm sst secret set ResendApiKey     re_...      --stage prod   # report + incident emails
pnpm sst secret set SlackWebhookUrl  https://... --stage prod   # run summaries
```

## Migrations

Apply `supabase/migrations/` to the stage's project before the first deploy and on every
schema change. `0025_nestrs_outbox.sql` and `0026_nestrs_schedule_claims.sql` hold the two
NestRS tables; the binaries refuse to boot without them.

```sh
supabase link --project-ref <ref>
supabase db push
```

## Deploy

```sh
pnpm sst deploy --stage prod      # or: pnpm deploy
```

Outputs print the `web` and `api` URLs and the `ledgerBucket` name.

## Post-deploy wiring

1. **Stripe webhook**: point the endpoint at `<api>/webhooks/stripe`.
2. **SDKs**: point them at `<api>` (`/v1/events`, `/v1/client-events`, `/v1/deploys`). The
   wire contract is unchanged: same statuses (200/207/400/401/413/422/503), same
   `{ error, code, retryable, request_id }` error body, `x-request-id` on every reply.
3. **Ledger uploads**: nothing to wire. A `.csv` landing in `LedgerUploads` reaches the worker
   through `LedgerUploadsQueue`. Tag it with `x-amz-meta-environment` and
   `x-amz-meta-workspace-id` (the dashboard does); untagged files import into `production` of
   the deployment's workspace.

## Environment variables

Every variable carries the `ANGELA_` prefix (the images set `NESTRS_ENV_PREFIX=ANGELA`).
`sst.config.ts` sets them for AWS; `docker-compose.yml` and `.env.example` for local runs.

| Variable | Binary | Meaning |
| --- | --- | --- |
| `ANGELA_ENV` | both | `production` (default), `development` or `test`. Development opens the local-only switches below. |
| `RUST_LOG` | both | log filter, e.g. `info,angela=debug`. Logs are JSON lines. |
| `ANGELA_HTTP__PORT` | both | listen port; `8080` in the images. The worker serves `/health/*` only. |
| `ANGELA_HTTP__CORS_ORIGINS` / `_METHODS` / `_HEADERS` / `_EXPOSED_HEADERS` | api | CORS for the browser SDK: `*` / `POST,OPTIONS` / `authorization,content-type,x-request-id,traceparent` / `x-request-id`. |
| `ANGELA_HTTP__MAX_BODY_BYTES` | api | request body cap; `6291456` (API Gateway's old limit). |
| `ANGELA_SEAORM__URL` | both | Postgres connection string. |
| `ANGELA_SQS__REGION` | both | SQS region. |
| `ANGELA_SQS__QUEUE_PREFIX` | both | prepended to every queue name (`angela-prod-`). |
| `ANGELA_SQS__ENDPOINT`, `ANGELA_SQS__ACCESS_KEY_ID`, `ANGELA_SQS__SECRET_ACCESS_KEY` | both | local emulator only; on AWS the task role signs. |
| `ANGELA_STORAGE__URL` | worker | `s3://<ledger bucket>`. |
| `ANGELA_STORAGE__REGION` | worker | the bucket's region. |
| `ANGELA_STORAGE__ENDPOINT`, `_FORCE_PATH_STYLE`, `_ACCESS_KEY`, `_SECRET_KEY` | worker | local emulator only; on AWS the task role signs. |
| `ANGELA_APP__WORKSPACE_ID` | both | the deployment's own workspace (webhooks, untagged uploads). |
| `ANGELA_APP__STRIPE_WEBHOOK_SECRET` | api | Stripe signing secret. Required outside development. |
| `ANGELA_APP__WEBHOOK_SKIP_SIGNATURE` | api | accept unsigned webhooks. Open by default in development only; can't be opened silently in production. |
| `ANGELA_APP__RECONCILE_LOOKBACK_SECS` | worker | how far back a run reloads reconciled events (7 days). |
| `ANGELA_APP__RECONCILE_GRACE_PERIOD_SECS` | worker | how long money may stay unmatched before "missing" fires (26 h). |
| `ANGELA_APP__AMOUNT_TOLERANCE_BPS`, `ANGELA_APP__AMOUNT_TOLERANCE_MIN_MINOR`, `ANGELA_APP__FEE_NET` | worker | amount-match relaxations (default: exact). |
| `ANGELA_APP__SLACK_WEBHOOK_URL` | worker | Slack run summaries; unset ⇒ none. |
| `ANGELA_APP__RESEND_API_KEY` | worker | Resend; unset ⇒ mock mode (emails logged, PDFs written to `REPORT_OUT_DIR`). |
| `ANGELA_APP__REPORT_FROM` | worker | the From of every email. |
| `ANGELA_APP__REPORT_OUT_DIR` | worker | where mock mode writes PDFs. |

### Renamed from the TypeScript services

| Before | Now |
| --- | --- |
| `SUPABASE_URL` + `SUPABASE_SECRET_KEY` (backend) | `ANGELA_SEAORM__URL` (direct Postgres) |
| `WORKSPACE_ID` | `ANGELA_APP__WORKSPACE_ID` |
| `STRIPE_WEBHOOK_SECRET`, `WEBHOOK_SKIP_SIGNATURE` | `ANGELA_APP__STRIPE_WEBHOOK_SECRET`, `ANGELA_APP__WEBHOOK_SKIP_SIGNATURE` |
| `RECONCILE_LOOKBACK_MINUTES`, `RECONCILE_GRACE_PERIOD_HOURS` | `ANGELA_APP__RECONCILE_LOOKBACK_SECS`, `ANGELA_APP__RECONCILE_GRACE_PERIOD_SECS` |
| `RECONCILE_CRON`, `REPORT_CRON` | fixed in code (hourly; 08:00 UTC) |
| `SQS_ENDPOINT`, `NORMALIZE_QUEUE_URL` | `ANGELA_SQS__ENDPOINT`, queue names + `ANGELA_SQS__QUEUE_PREFIX` |
| `S3_ENDPOINT`, `LEDGER_BUCKET` | `ANGELA_STORAGE__ENDPOINT`, `ANGELA_STORAGE__URL` |
| `LOG_LEVEL` | `RUST_LOG` |
| `WEBHOOK_PORT`, `INGEST_PORT`, `LEDGER_IMPORT_PORT` | one port, `ANGELA_HTTP__PORT` |

## Known gaps and potential bugs (before this is production-grade)

### Gaps


- **Migrations in CI**: `supabase db push` isn't a pipeline step yet.
- **Multi-tenant webhook routing**: webhooks still bind one `ANGELA_APP__WORKSPACE_ID`;
  routing Connect webhooks by `event.account` is open.
- **WAF**: add a web ACL on the load balancer before public launch.
- **Dashboard on Next.js 14**: `next@14.2.35` closes the critical middleware
  authorization bypass, but other high and critical advisories (Image
  Optimization RCE, Server Actions DoS/SSRF) are fixed only in Next.js 15.5.28+.
  Until the dashboard moves to 15.x, the Security workflow's `pnpm audit` reports
  without blocking.
- **Normalizer coverage**: Stripe webhooks are mapped for charges, payment
  intents and refunds only. Disputes, payouts, invoices and subscriptions are
  skipped, so the `missing_dispute` and `missing_subscription_charge` rules see
  webhook data only through the SDK.
- **Not yet exercised on AWS**: ECS task-role credentials (SQS and S3 with no
  static keys), the load balancer's `/health/ready` check and
  `ANGELA_SQS__QUEUE_PREFIX` are tested against the local emulator only.
- **NestRS from a fork**: `nest-rs` is a git dependency on
  `HatemSaadallah/NestRS@integration/angela` until YV17labs/NestRS #30–#35 merge;
  then switch to the released crate.

### Potential bugs

- **A shorter ledger re-upload keeps stale rows**: re-uploading a CSV with
  fewer lines leaves the dropped lines' `ledger_entries` behind, so a duplicate
  fixed by deleting a line is never resolved. Deleting them needs a decision on
  `incidents.ledger_entry_id`, which references those rows with no `ON DELETE`.
  Pinned by the ignored test
  `ledger::import_tests::a_corrected_upload_that_drops_a_line_drops_its_row`.
- **Case-only reference collisions**: two ledger references that differ only by
  letter case produce the same incident dedupe key; if both raise an incident in
  one run, the insert can hit the unique constraint and fail the whole run.
- **Tolerance and fee-net don't combine**: a ledger booked net of fees and also
  off by a cent is flagged `amount_mismatch`.
- **Webhook without an `id`**: an event with no `id` is stored with an empty
  `stripe_event_id`, so a second such event dedupes against the first.
- **Webhook error bodies**: refusals (e.g. `Signature check failed: …`) are
  plain text labelled `application/json`, as API Gateway sent them before;
  NestRS rewrites non-JSON error replies, so changing the label needs care.
