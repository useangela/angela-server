# Deploying fin-integrity

Infrastructure is [SST v3](https://sst.dev) — all AWS, region **eu-west-1**, defined in
[`sst.config.ts`](./sst.config.ts). The database is **Supabase** (external, managed) — there is
no RDS/VPC and therefore no NAT Gateway.

## What gets created

| Resource | Serves | Trigger |
| --- | --- | --- |
| `Web` (Next.js/OpenNext) | the dashboard | CloudFront + Lambda |
| `IngestApi` | `/v1/events`, `/v1/client-events` | API Gateway → `ingest` |
| `WebhookApi` | `/webhooks/stripe` | API Gateway → `webhook-ingest` |
| `LedgerUploads` (S3 bucket) | ledger CSV uploads | S3 `ObjectCreated` → `ledger-import` |
| `NormalizeQueue` | async normalization | SQS → `normalize-event` |
| `ReconcileCron` | hourly reconciliation | EventBridge `rate(1 hour)` |
| `DailyReportCron` | daily report | EventBridge `cron(0 8 * * ? *)` |

### Resource naming & environments

The **stage** is the environment boundary. Deploying `--stage prod` names every physical
resource `fin-integrity-prod-*`; a later `--stage staging` gets `fin-integrity-staging-*` with no
collision. Never hardcode `prod` into a logical name — deploy with the stage instead.

Each stage wants its **own EU Supabase project** (separate database). Keep a personal `dev`
stage on the Supabase free tier; use Pro (\$25/mo, for daily backups) for `prod`.

## Prerequisites

1. **AWS credentials** for an account/role that can deploy to `eu-west-1`.
2. A **Supabase project in an EU region** (ideally `eu-west-1`) for this stage — co-located so
   merchant data stays in the EU and every Lambda→DB call avoids a transatlantic hop.
3. `pnpm install` (installs `sst`), Node 20+.

## One-time per stage: set secrets

Required:

```sh
pnpm sst secret set SupabaseUrl            https://<ref>.supabase.co   --stage prod
pnpm sst secret set SupabasePublishableKey sb_publishable_...          --stage prod
pnpm sst secret set SupabaseSecretKey      sb_secret_...               --stage prod
pnpm sst secret set StripeWebhookSecret    whsec_...                   --stage prod
```

Keys come from **Supabase → Settings → API Keys** (the new `sb_publishable_` /
`sb_secret_` format; the legacy `anon`/`service_role` JWTs also still work in these
same secrets if you prefer).

Optional integrations (set to an empty string if unused — blank is treated as unset):

```sh
pnpm sst secret set ResendApiKey     re_...     --stage prod   # daily report email
pnpm sst secret set SlackWebhookUrl  https://... --stage prod   # incident alerts
```

## Migrations

The 18 migrations in `supabase/migrations/` are applied to your **local** DB only. Point the
Supabase CLI at the cloud project and push before the first deploy (and in CI thereafter):

```sh
supabase link --project-ref <ref>
supabase db push
```

## Deploy

```sh
pnpm sst deploy --stage prod      # or: pnpm deploy
```

Outputs print the `web`, `ingestApi`, `webhookApi` URLs and the `ledgerBucket` name.

For local iteration against your own stage, `pnpm sst dev` gives live-reload Lambdas.

## Post-deploy wiring

1. **Stripe webhook** → point your Stripe endpoint at `<webhookApi>/webhooks/stripe`.
2. **Ledger uploads** → nothing to wire. Uploading a `.csv` to the `LedgerUploads` S3 bucket
   fires `ledger-import` natively (S3 `ObjectCreated` event source). Point your upload flow (or
   drop files) at that bucket.
3. **APP_URL / custom domain** — add a domain to the `Web` component and set `APP_URL` before
   wiring real Stripe **Connect** onboarding.

## Known gaps (before this is production-grade)

- **Migrations in CI** — `supabase db push` isn't yet a pipeline step; today it's manual.
- **Multi-tenant webhook routing** — `webhook-ingest` still binds a single `WORKSPACE_ID`;
  routing Connect webhooks by `event.account` is an open item.
- **WAF** — deferred (~\$8/mo). Add a web ACL on the three public APIs before public launch.
- **Graviton/arm64** — a ~20% compute saving; enable per-function once verified against the
  OpenNext image optimizer.
