# angela-server

Incident-response platform for financial systems. Detects mismatches between
Stripe events and an internal ledger, and raises **incidents** with evidence.

The backend is Rust on [NestRS](https://nestrs.dev): two binaries built from one
`Dockerfile`, Postgres on Supabase, SQS and S3 on AWS. The dashboard
(`apps/web`) is Next.js. Deploying is in [DEPLOY.md](./DEPLOY.md).

## Architecture

```
SDKs ──────▶ api  /v1/events, /v1/client-events, /v1/deploys ─▶ financial_events, ledger_entries, …
Stripe ────▶ api  /webhooks/stripe ─▶ raw_events ─┐ (same transaction: outbox)
                                                   └▶ SQS normalize ─▶ worker ─▶ financial_events
S3 *.csv ──▶ SQS ledger-uploads ─▶ worker ─▶ ledger_entries (+ ledger_imports, deduped by ETag)
cron hourly ─▶ worker reconcile ─▶ incidents + reconciliation_runs ─▶ Slack, email
cron 08:00 ─▶ worker daily report ─▶ PDF by email (Resend)
```

| Binary | Runs |
| --- | --- |
| `api` (`apps/api`) | the HTTP edge: SDK ingest with API keys, Stripe webhooks (signature checked), `/health/*` |
| `worker` (`apps/worker`) | the `normalize` queue, the `ledger-uploads` listener, the reconcile and report crons, `/health/*` |

Each request, job and message is one unit of work: its writes commit together
or not at all. A job pushed while handling a webhook goes through a transactional
outbox, so a raw event is never stored without its normalize job. Crons run
with `replicas = "one"`: each occurrence is claimed in Postgres, so any number
of worker replicas fires it exactly once.

## Prerequisites

- Rust (stable, see `Dockerfile`) and Docker
- Node 20 + pnpm (`corepack enable`), for the dashboard and SST
- [Supabase CLI](https://supabase.com/docs/guides/cli) · [Stripe CLI](https://stripe.com/docs/stripe-cli) (for webhook testing)

## Quick start

```bash
pnpm install
cp .env.example .env

make db-start                   # supabase start  (Postgres on :54322, Auth, Studio)
make db-reset                   # migrations + seed the workspace row
make up                         # AWS emulator (moto: SQS + S3) + api (:8080) + worker (:8081)

# In another shell, drive an event end-to-end:
make seed-webhook               # POST fixtures/stripe-charge-succeeded.json
#   -> raw_events, then financial_events (through the normalize queue)
make import-ledger              # CSV -> bucket -> S3 notification -> worker -> ledger_entries
make reconcile-once             # one sweep -> incidents + reconciliation_runs
make report-once                # daily report now (no Resend key: PDFs land in ./out)
```

To iterate without rebuilding images, keep the emulator in Docker and run the
binaries with cargo:

```bash
docker compose up -d aws aws-init
make api                        # in one shell
make worker                     # in another
```

### Testing a real Stripe signature

```bash
stripe listen --forward-to localhost:8080/webhooks/stripe   # copy whsec_... into .env
#   set ANGELA_APP__STRIPE_WEBHOOK_SECRET and ANGELA_APP__WEBHOOK_SKIP_SIGNATURE=false
stripe trigger charge.succeeded
```

### Dev scripts (dashboard env: `apps/web/.env.local`)

```bash
pnpm --filter @angela/web gen-key <workspace_id> [test|live] [--publishable]
pnpm --filter @angela/web seed-demo          # demo merchants; `make seed-users` adds the reconcile pass
pnpm --filter @angela/web upload-ledger [file.csv] [environment] [workspace_id]
```

The worker image also takes one-shot commands:
`worker reconcile-once [workspace [environment [trigger-key]]]` and
`worker report-once [workspace]`.

## Project layout

```
apps/api/            the api binary (module wiring only)
apps/worker/         the worker binary (+ one-shot commands)
apps/web/            Next.js dashboard (+ dev scripts)
crates/features/     everything else, one module per feature:
  common/            config, errors (the SDK's error contract), request ids, environments
  entities/          SeaORM entities for the Supabase schema
  ingest/            /v1 ingest: API keys, validation, writes
  webhook/           Stripe signature + raw_events + normalize job
  normalize/         the normalize queue: raw event -> financial_events
  ledger/            CSV parser + S3-notification import
  reconcile/         the engine (pure), suspect deploys, source health, the sweep
  report/            the daily report: data, PDF, delivery
supabase/migrations/ schema (source of truth)
fixtures/            sample Stripe event + ledger CSV
scripts/local-aws.py queues, bucket and notification for the local emulator
```

## Reconciliation rules

Deterministic batch (`crates/features/src/reconcile/engine.rs`), matched on `(type, reference)`:

1. `payment_missing_ledger`: Stripe payment, no ledger entry
2. `duplicate_ledger`: same reference recorded ≥2× in the ledger
3. `missing_refund`: Stripe refund, no ledger refund
4. `amount_mismatch`: matched pair, amounts differ (tolerance and fee-net optional)
5. `currency_mismatch`: matched pair, currencies differ
6. `missing_dispute`: a lost dispute the ledger never booked
7. `missing_subscription_charge`: a billing period ended with no charge

"Missing" rules apply timing guards so a Stripe event that arrives before its
ledger import isn't falsely flagged: empty ledger, a grace period
(`ANGELA_APP__RECONCILE_GRACE_PERIOD_SECS`) and a coverage watermark. Incidents
dedupe on a stable per-problem key, so repeated runs never duplicate; fixed
problems auto-resolve. Each run also flags suspect deploys and silent sources.

## Commands

`make help` lists everything. Common: `make test`, `make lint`, `make up`.

`make test` runs the unit tests everywhere and the database tests against the
local Postgres (`ANGELA_TEST_DATABASE_URL` overrides it; they skip without one).
