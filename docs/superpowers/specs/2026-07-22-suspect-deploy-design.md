# Suspect Deploy — design spec

**Date:** 2026-07-22
**Status:** Approved (design), pending implementation plan

## Context

fin-integrity is "Sentry for payment reconciliation": an SDK captures money
events, a reconcile engine compares processor and ledger sides, and mismatches
become **incidents** (typed, per-environment, with severity and dispositions).
The product already mirrors Sentry's spine — SDK, environments, breadcrumbs,
incidents, reconcile runs.

Sentry's most distinctive workflow feature is **suspect commits / releases**:
connecting a problem to the exact deploy that introduced it, turning triage
"from guesswork to data-driven." The money-native version is more compelling
still: *"your last deploy broke your refunds — here's the dollar impact."* This
spec designs that feature: **Suspect Deploy**.

## Goals & decisions

Decisions locked during brainstorming:

- **Scope:** build the release/deploy plumbing **and** a Releases page, but the
  marquee is the automatic **suspect-deploy attribution** (attribution-first).
- **Attribution approach:** **time-based, deploy-anchored** (chosen over
  per-event `release` tagging and over first-seen). A deploy already tells us
  *when* to look, so we do a **before/after rate comparison anchored at each
  deploy marker** — not blind changepoint detection. Crucially this needs **no
  per-event `release` tag**, so it works for Stripe-webhook-only merchants as
  well as SDK users.
- **Delivery:** **both** — a push (email/Slack) the moment a suspect is first
  detected, and a passive dismissable callout in the UI.
- **Deploy sources:** three entry points converging on one `deploys` table —
  **SDK call**, **API endpoint**, and a **dashboard button**. (GitHub/CI
  auto-ingest is a follow-up.)

Success criterion: after a deploy that regresses a discrepancy type, the
operator is told — within a reconcile cycle — which release is suspect, which
incident type spiked, and the dollar impact, without having tagged any events.

## Non-goals (v1)

- Per-event `release` column / tagging (the deploy-marker timeline replaces it).
- Blind changepoint detection with no deploy marker (markers anchor us).
- Python SDK + framework-adapter `recordDeploy` parity (follow-up, mirrors how
  `environment` rolled out).
- GitHub Deployments auto-ingest (OAuth + webhooks) — follow-up.
- A dedicated "suspect deploy" notification toggle — v1 reuses the incident
  recipients.

## Data model

One migration adds two tables.

### `deploys` — the timeline markers

```
id            uuid pk default gen_random_uuid()
workspace_id  uuid not null references workspaces(id) on delete cascade
environment   text not null                 -- which env this deploy targeted
release       text not null                 -- free-form label: "v2.3.0", a git SHA, etc.
deployed_at   timestamptz not null default now()
source        text not null default 'api'   -- 'sdk' | 'api' | 'dashboard'
created_by    uuid references auth.users(id) on delete set null  -- dashboard entries
created_at    timestamptz not null default now()
```
- Index: `(workspace_id, environment, deployed_at desc)`.
- RLS: workspace members can `select`; writes go through the service role
  (ingest endpoint + dashboard server action).
- `release` validation (lightweight, Sentry-ish): trimmed, 1–200 chars, no
  newlines/tabs, not empty. More permissive than the environment validator
  because release names legitimately contain `@`, `.`, `+`, `-`.

### `suspect_deploys` — persisted detections

Persisted (not computed on read) so we notify exactly once and allow dismissal.

```
id             uuid pk default gen_random_uuid()
workspace_id   uuid not null references workspaces(id) on delete cascade
environment    text not null
deploy_id      uuid not null references deploys(id) on delete cascade
incident_type  text not null
before_rate    numeric not null             -- incidents/event in the before window
after_rate     numeric not null             -- incidents/event in the after window
incident_count int not null                 -- attributed incidents in the after window
impact         jsonb not null default '[]'  -- [{ "currency": "usd", "minor": "412000" }, …]
detected_at    timestamptz not null default now()
notified_at    timestamptz
status         text not null default 'open'  -- 'open' | 'dismissed'
constraint uq_suspect unique (workspace_id, deploy_id, incident_type)
```
- Index: `(workspace_id, environment, status)`.
- RLS: workspace members `select`; writes via service role.

## Detection engine

Runs as a **post-step of the hourly reconcile sweep**, per workspace ×
environment (reconcile already iterates this and has the service-role db).
New module, e.g. `services/reconcile/src/suspect.ts`, called after `runOne`.

### Windows

For each deploy `D` in `(workspace, environment)` with
`deployed_at` within the **lookback** (default 7 days):
- `after` window = `[D.deployed_at, min(next_deploy.deployed_at, now))`, capped
  at a max length (default 14 days).
- `before` window = the equal-length window immediately preceding
  `D.deployed_at`.

### Rate

All windows are measured on the **event's `occurred_at`** (when the money
moved), **not** the incident's `created_at` (which lags by the reconcile grace
period and would smear attribution across deploys). Incidents join to their
`financial_events.occurred_at` via `incidents.financial_event_id`; incidents
without an event id fall back to `incidents.created_at`.

For each `incident_type`:
```
rate(window) = incidents_of_type_in_window / total_events_in_window
```
Normalizing by event volume prevents "this release had more traffic → more
incidents" false positives.

### Flag condition

A deploy is suspect for a type when **all** hold (constants tunable, starting
values):
- `after_rate >= FACTOR * before_rate`   (FACTOR = 3)
- `after_rate >= FLOOR`                   (FLOOR = 0.01 — 1% of events)
- `after_count >= MIN_AFTER_COUNT`        (MIN_AFTER_COUNT = 5)
- `events_before >= MIN_EVENTS && events_after >= MIN_EVENTS` (MIN_EVENTS = 20)

`before_rate = 0` is allowed (a type that didn't exist before the deploy and
now clears the floor + count guards is the strongest signal). The FACTOR test
is skipped when `before_rate == 0` (any nonzero after passing the other guards
qualifies).

### Impact & persistence

- Impact = the after-window incidents of that type, summed **per currency**
  (stored as the `impact` jsonb array).
- Upsert into `suspect_deploys` on `(workspace_id, deploy_id, incident_type)`.
  A row inserted for the first time has `notified_at = null` and is queued for
  the notification step. Re-running the sweep updates rates/impact/count but
  does not re-notify.

### Known ceilings (documented in code comments)

- Hourly reconcile → hour-granular detection; a very fresh deploy won't fire
  until it has `MIN_EVENTS` of after-traffic.
- Coincidental deploys near an unrelated spike can mis-attribute — mitigated by
  per-incident-type testing and the operator **dismiss** action.
- Attribution is per `(environment, incident_type)`; a deploy that regresses
  multiple types produces multiple suspect rows (intentional — each is its own
  finding with its own impact).

## Delivery

### Push (both, decision)

After the detection step, any `suspect_deploys` row with `notified_at is null`
triggers a notification to the workspace's **incident recipients** (reuse
`notification_prefs.incident_email` — the same list the recipients UI manages),
then `notified_at` is set. Delivery reuses the existing `sendMail` and Slack
webhook path from `services/reconcile`.

Message shape:
> 🚀 **Suspect deploy: `v2.3.0` (production)**
> `payment_missing_ledger` jumped **0.3% → 6%** — 47 incidents, **$4,120**,
> since the deploy 2h ago.

### Passive

- **Releases page:** open suspect callouts at the top (release, type,
  before→after rate, count, $ impact, "detected Xh ago", **Dismiss**).
- **Overview page:** a compact banner when any open suspect exists in the active
  environment, linking to Releases.

## Ingestion surface

### `POST /v1/deploys` (ingest service)

Secret-key auth (`fi_sk_…`), same as `/v1/events`. Body:
```
{ "release": "v2.3.0", "environment"?: "production", "deployed_at"?: "2026-07-22T16:00:00Z", "source"?: "sdk" }
```
- `environment` resolves like events: `cleanEnvironment(body.environment) ??
  keyRow.env_slug ?? "production"`.
- `deployed_at` parses as ISO, defaults to now.
- `source` is an optional body field; the SDK sends `"sdk"`, raw callers omit
  it and get the `"api"` default (only `'sdk' | 'api'` are accepted here; the
  dashboard sets `'dashboard'` directly).
- Inserts a `deploys` row. Returns `200 { id }`.

### Node SDK `recordDeploy`

```
client.recordDeploy("v2.3.0", { environment?, deployedAt? }): Promise<void>
```
A thin, un-batched `fetch` to `/v1/deploys` with the client's auth header,
fail-open (never throws into a deploy pipeline), `source: 'sdk'`. Deploys are
infrequent, so no batching. Node SDK only in v1.

### Dashboard "Record a deploy"

A form on the Releases page (owner/admin — `canManageKeys`). Server action
inserts a `deploys` row via the service client for the active workspace + active
environment, `source: 'dashboard'`, `created_by: user.id`.

## UI

- **New "Releases" nav item** in the dashboard sidebar.
- **Releases page** (`/releases`, scoped to the active environment via the
  existing env switcher):
  1. "Record a deploy" button (owner/admin) → modal with a release-name input.
  2. **Suspect-deploy callouts** (the star) — one card per open suspect:
     release, incident type, before→after rate, count, $ impact, detected-ago,
     Dismiss.
  3. **Release list** — each deploy marker newest-first with its window health
     over `[deployed_at, next_deploy or now)`: events, incidents opened, **match
     rate** (reconciled events ÷ total events in the window), and $ unreconciled.
- **Overview** gains the compact suspect banner.
- Dismiss = server action setting `status = 'dismissed'` (owner/admin).

## Permissions

- Record a deploy (dashboard) and dismiss a suspect: `canManageKeys`
  (owner/admin).
- View Releases + suspects: any workspace member (RLS `select`).
- The `POST /v1/deploys` endpoint: valid secret key for the workspace.

## Testing

- **Engine unit tests** (`services/reconcile`): synthetic events + incidents
  across a deploy boundary →
  - a genuine rate jump past the guards produces one suspect with the correct
    per-currency impact and count;
  - a stable rate (no jump) produces none;
  - a tiny sample (below `MIN_EVENTS`) produces none (volume guard);
  - `before_rate == 0` with enough after-volume flags.
- **Ingest endpoint test:** `POST /v1/deploys` inserts a marker (mock db);
  bad/missing key → 401; env resolves from key when omitted.
- **SDK test:** `recordDeploy` POSTs to `/v1/deploys` with the auth header and
  the right body; fail-open on network error.
- **Migration** applies cleanly locally.
- **Manual end-to-end** (local Supabase + MinIO): record a deploy, seed a spike
  of one incident type after it, run reconcile once, confirm a suspect row +
  notification + the Releases page callout, and that Dismiss hides it.

## Rollout / follow-ups (not v1)

- Python SDK + framework-adapter `recordDeploy` parity.
- GitHub Deployments / release auto-ingest.
- Dedicated "suspect deploy" notification toggle in the recipients matrix.
- Per-incident "deployed during `vX`" context on incident detail.
- Superdashboard (operator) view of suspects across tenants.
