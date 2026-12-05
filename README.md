# angela-server

[![CI](https://github.com/useangela/angela-server/actions/workflows/ci.yml/badge.svg)](https://github.com/useangela/angela-server/actions/workflows/ci.yml)
[![Security](https://github.com/useangela/angela-server/actions/workflows/security.yml/badge.svg)](https://github.com/useangela/angela-server/actions/workflows/security.yml)
![Rust 1.100](https://img.shields.io/badge/rust-1.100-orange?logo=rust)
![NestRS](https://img.shields.io/badge/framework-NestRS-6e40c9)
![AWS eu-west-1](https://img.shields.io/badge/AWS-eu--west--1-FF9900?logo=amazonaws)

Incident-response platform for financial systems. Detects mismatches between
Stripe events and an internal ledger, and raises **incidents** with evidence.

The backend is Rust on [NestRS](https://nestrs.dev): two binaries built from one
`Dockerfile`, Postgres on Supabase, SQS and S3 on AWS. The dashboard
(`apps/web`) is Next.js. Deploying is in [DEPLOY.md](./DEPLOY.md).

## Architecture

```mermaid
flowchart LR
    sdk([SDKs]):::ext
    stripe([Stripe]):::ext
    upload([Dashboard / ops<br/>CSV upload]):::ext

    subgraph aws [AWS · eu-west-1]
        lb[Load balancer]
        subgraph ecs [ECS cluster]
            api[["api<br/>(2–6 tasks)"]]
            worker[["worker<br/>(2–4 tasks)"]]
        end
        nq[(SQS<br/>normalize)]
        lq[(SQS<br/>ledger-uploads)]
        bucket[(S3<br/>ledger bucket)]
    end

    subgraph supa [Supabase · EU]
        pg[(Postgres)]
    end

    slack([Slack]):::ext
    resend([Resend email]):::ext

    sdk -- "/v1/events · client-events · deploys" --> lb
    stripe -- "/webhooks/stripe" --> lb
    lb --> api
    api -- "writes + outbox" --> pg
    api -. "outbox relay" .-> nq
    nq --> worker
    upload --> bucket
    bucket -- "ObjectCreated *.csv" --> lq
    lq --> worker
    worker <--> pg
    worker -- "run summaries" --> slack
    worker -- "incidents · daily PDF" --> resend

    classDef ext fill:#f6f8fa,stroke:#8c959f,color:#24292f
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

### A Stripe webhook, end to end

```mermaid
sequenceDiagram
    autonumber
    participant S as Stripe
    participant A as api
    participant DB as Postgres
    participant Q as SQS normalize
    participant W as worker

    S->>A: POST /webhooks/stripe (Stripe-Signature)
    A->>A: verify HMAC-SHA256, 5 min tolerance
    rect rgb(240, 246, 255)
    note over A,DB: one transaction
    A->>DB: insert raw_events (idempotent on event id)
    A->>DB: insert nestrs_outbox (normalize job)
    end
    A-->>S: 200 {"received": true}
    DB-->>Q: outbox relay publishes the job
    Q->>W: deliver (retries 5×, then normalize-dlq)
    W->>DB: upsert financial_events (one transaction per job)
```

### Incident lifecycle

```mermaid
stateDiagram-v2
    [*] --> open: a reconcile run finds the problem
    open --> resolved: a later run no longer finds it
    resolved --> reopened: it comes back
    reopened --> resolved: fixed again
    open --> ignored: marked ignored (the sweep leaves it alone)
    reopened --> ignored
```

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
make report-once                # daily report now (no Resend key: `docker compose cp worker:/reports ./out`)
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

## Tests and CI

```mermaid
flowchart LR
    pr([pull request]) --> lint[fmt + clippy<br/>-D warnings]
    pr --> test[unit + DB + S3/SQS tests<br/>Postgres 17 · moto]
    pr --> e2e[api + worker booted<br/>smoke · CORS · one-shots]
    pr --> img[Docker images<br/>through docker-compose]
    pr --> web[dashboard<br/>typecheck + build]
    pr --> hyg[migrations · scripts<br/>actionlint]
    sec([weekly + lockfile changes]) --> deny[cargo-deny · pnpm audit]
```

| Workflow job | What it proves |
| --- | --- |
| `lint` | `cargo fmt`, `cargo clippy -- -D warnings` (no `unwrap` outside tests) |
| `test` | every unit test, plus the database tests on a real Postgres with all migrations, and the storage/queue tests on the moto emulator (`cargo nextest`, JUnit report uploaded) |
| `e2e` | both binaries booted on Postgres + moto; `scripts/smoke.py` drives SDK ingest, auth and limits, signed and forged webhooks, the worker's normalization and an S3 → SQS ledger import (once, though notified twice); a CORS preflight; `reconcile-once` and `report-once`; no `ERROR` in the logs |
| `containers` | the release images built and run through the real `docker-compose.yml`, the same smoke against them |
| `web` | `tsc` and `next build` for the dashboard, the dev scripts load |
| `hygiene` | migration numbering, Python and shell scripts, workflow lint |
| Security | `cargo deny` (advisories, sources), `pnpm audit`, Dependabot weekly |

Locally: `make lint`, `make test`, and with the stack up,
`python scripts/smoke.py http://localhost:8080 <database-url> http://localhost:9324`.

## Commands

`make help` lists everything. Common: `make test`, `make lint`, `make up`.

`make test` runs the unit tests everywhere and the database tests against the
local Postgres (`ANGELA_TEST_DATABASE_URL` overrides it; they skip without one).
