# angela-server

Incident-response platform for financial systems. Detects mismatches between
Stripe events and an internal ledger CSV, and raises **incidents** with evidence.

Solo-founder MVP: Supabase (Postgres/Storage) + AWS-shaped serverless handlers,
TypeScript everywhere, deterministic batch reconciliation. No auth in v1 (single
hardcoded workspace).

## Architecture

```
Stripe ─▶ API Gateway ─▶ webhook-ingest ─▶ raw_events (Postgres)
                                          └▶ SQS normalize-queue ─▶ normalize-event ─▶ financial_events
EventBridge (hourly) ─▶ reconcile ─▶ incidents + reconciliation_runs ─▶ (Slack)
Supabase Storage CSV ─▶ ledger-import ─▶ ledger_entries
```

**Local dev uses "free shims"** — the handler code is identical to what deploys
to AWS; only the local trigger differs:

| Service          | Prod trigger            | Local shim (`src/local.ts`)     |
| ---------------- | ----------------------- | ------------------------------- |
| `webhook-ingest` | API Gateway (HTTP API)  | node:http server (`:3000`)      |
| `normalize-event`| SQS event source mapping| ElasticMQ long-poll loop        |
| `reconcile`      | EventBridge cron        | `node-cron` (M4)                |
| `ledger-import`  | Supabase Storage event  | HTTP / script trigger (M3)      |

SQS is emulated by **ElasticMQ**; the queue is a plain AWS-SDK endpoint override,
so swapping to real SQS (or Floci) later is a one-line env change.

## Prerequisites

- Node 20 (`nvm use`) · pnpm (`corepack enable`) · Docker
- [Supabase CLI](https://supabase.com/docs/guides/cli) · [Stripe CLI](https://stripe.com/docs/stripe-cli) (for webhook testing)

## Quick start

```bash
pnpm install
cp .env.example .env            # then fill SUPABASE_SERVICE_ROLE_KEY (see below)

make db-start                   # supabase start  (Postgres/Storage/Studio)
make db-reset                   # apply migrations + seed the workspace row
#   -> copy the service_role key from `supabase status` into .env

make up                         # ElasticMQ + node runners (docker compose --build)
#   webhook-ingest on http://localhost:3000/webhooks/stripe

# In another shell, drive an event end-to-end:
make seed-webhook               # POST fixtures/stripe-charge-succeeded.json
#   -> row appears in raw_events, then financial_events (via the queue)
```

For fast iteration without rebuilding containers, run the runners on the host:

```bash
make db-start && make infra     # Supabase + just ElasticMQ
make dev                        # webhook-ingest + normalize-event via tsx
```

### Testing a real Stripe signature

```bash
stripe listen --forward-to localhost:3000/webhooks/stripe   # copy whsec_... into .env
#   set WEBHOOK_SKIP_SIGNATURE=false, restart the runner
stripe trigger charge.succeeded
```

## Project layout

```
packages/shared/     @angela/shared — types, env (zod), Supabase + SQS clients, dedupe keys
services/
  webhook-ingest/    verify sig -> raw_events -> enqueue        [implemented]
  normalize-event/   SQS -> financial_events                    [implemented]
  ledger-import/     CSV -> ledger_entries                      [implemented]
  reconcile/         batch matching -> incidents                [implemented]
apps/web/            Next.js dashboard                           [M6]
supabase/migrations/ schema (source of truth)
elasticmq/           local SQS config
fixtures/            sample Stripe event + ledger CSV
```

## Reconciliation rules

Deterministic batch (`reconcile`), exact match on `(type, reference)`:

1. `payment_missing_ledger` — Stripe payment, no ledger entry
2. `duplicate_ledger` — same reference recorded ≥2× in the ledger
3. `missing_refund` — Stripe refund, no ledger refund
4. `amount_mismatch` — matched pair, amounts differ
5. `currency_mismatch` — matched pair, currencies differ

"Missing" rules apply three timing guards so a Stripe event that arrives before
its ledger import isn't falsely flagged: empty-ledger, a grace period
(`RECONCILE_GRACE_PERIOD_HOURS`), and a coverage watermark. Incidents dedupe on a
stable per-problem key (upsert), so repeated hourly runs never duplicate; fixed
problems auto-resolve.

```bash
make import-ledger      # upload fixtures/ledger-sample.csv -> ledger_entries
make reconcile-once     # run one pass -> incidents + reconciliation_runs
```

## Status

- ✅ Schema, `@angela/shared`, local Docker stack (ElasticMQ + runners)
- ✅ Full pipeline: `webhook-ingest` → `normalize-event` → `ledger-import` → `reconcile`
- ✅ 13 unit tests (normalizer, CSV parser, matching engine)
- ⏳ Deploy to AWS + Supabase (M5), Next.js dashboard (M6)

## Commands

`make help` lists everything. Common: `make test`, `make typecheck`, `make up`, `make dev`.

## What's deliberately excluded from v1

Auth/multi-tenant, non-Stripe processors, real-time reconciliation, configurable
rule engine, AI, historical backfill, advanced dashboard, SOC2 tooling. Each
waits for a concrete trigger (second customer, enterprise questionnaire, SLA).
