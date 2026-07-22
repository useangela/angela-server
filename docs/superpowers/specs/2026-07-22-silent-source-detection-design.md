# Silent-Source Detection — design spec

**Date:** 2026-07-22
**Status:** Approved (design), pending implementation plan

## Context

In a reconciliation product the scariest failure isn't a mismatch — it's
**silence**. When a data feed dies (a webhook gets misconfigured, an SDK key is
revoked, a deploy breaks the instrumentation, a nightly ledger export stops),
data simply stops arriving. Reconciliation then goes *quiet too*: there's
nothing to compare, so no incidents fire, and the dashboard looks healthy while
money goes unwatched. Worse, if only the **ledger** feed dies, processor events
keep arriving with nothing to match against, manufacturing a flood of false
"missing ledger" incidents.

This is the Sentry "cron/uptime monitor" analog: detect the *absence* of expected
data. It's the next Tier-1 idea from the product brainstorm.

## Goals & decisions

Decisions locked during brainstorming:

- **Scope:** monitor **both** feeds — each processor `source` (distinct
  `financial_events.source`: `stripe`, `custom`, …) **and** the ledger feed
  (treated as one synthetic source). All **auto-discovered** — a source appears
  the first time it sends; no configuration.
- **Detection approach:** **adaptive, auto-learned cadence** (chosen over an
  absolute global threshold and over per-source configured expectations). Each
  source learns its own normal rhythm; a chatty feed alerts fast, a sparse feed
  needs a long silence — automatically. Matches the product's DNA (environments,
  releases, suspect-deploy are all auto-discovered/adaptive).
- **Delivery:** a **push** notification is the point (you're not watching a
  dashboard when a feed dies), plus a passive surface. Alert once on going
  silent; auto-**resolve** and send a reassuring note when data resumes.
- **UI home:** a **"Source health" section on the existing Integrations page**
  (no new nav item) + an Overview banner. Silence is a *live state*, so the
  banner **auto-clears on resume** — there is no manual dismiss.

Architecturally this mirrors **Suspect Deploy**: a reconcile-sweep post-step, a
pure detector, a persisted state table, push + passive UI. Reuse those patterns.

Success criterion: within one reconcile cycle of a feed crossing its
silence threshold, the operator is told which source went quiet, how long ago,
and its normal cadence — with no per-source configuration.

## Non-goals (v1)

- Per-source **configured** expected cadence (override) — a follow-up.
- **Muting** a known-intermittent source — a follow-up.
- Slack-interactive actions; a toggle to suppress the "resumed" note.
- Any SDK or ingest change — sources already carry `source`; detection is
  entirely server-side.

## Data model

One migration adds one table.

### `source_health` — per-source learned state + alert

One row per `(workspace, environment, source)`, **upserted every sweep**. It is
both the detector's state and the Integrations board's data.

```
id                 uuid pk default gen_random_uuid()
workspace_id       uuid not null references workspaces(id) on delete cascade
environment        text not null
source             text not null                 -- 'stripe' | 'custom' | … | 'ledger'
side               text not null                 -- 'processor' | 'ledger'
last_event_at      timestamptz                   -- most recent received event (created_at)
typical_gap_seconds numeric                      -- learned cadence (90th-pct inter-event gap)
event_count        integer not null default 0    -- events over the lookback
status             text not null default 'healthy' check (status in ('healthy','silent'))
silent_since       timestamptz                   -- set when it goes silent, cleared on resume
notified_at        timestamptz                   -- when the silent alert was sent
resolved_at        timestamptz                   -- when it last resumed
updated_at         timestamptz not null default now()
constraint uq_source_health unique (workspace_id, environment, source)
```
- Index: `(workspace_id, environment, status)`.
- RLS: workspace members `select`; writes via the service role (reconcile).

## Detection engine

Runs as a **post-step of the hourly reconcile sweep**, per workspace ×
environment (same place `detectSuspectDeploys` runs). New module
`services/reconcile/src/source-health.ts`: a pure assessor + a DB wrapper.

### The time axis: `created_at`, not `occurred_at`

Silence is about **when we last received data**, not the money's own timestamp.
A source can legitimately send backdated events (a replay, a late ledger
export). So all detection is measured on `created_at` (ingest/receipt time),
unlike suspect-deploy which uses `occurred_at`.

### Pure assessor

```ts
interface SourceInput {
  source: string; side: 'processor' | 'ledger';
  timestamps: string[];               // created_at ISO over the lookback (bounded)
  priorGapSeconds?: number | null;    // typical_gap_seconds from the stored source_health, if any
  priorLastEventAt?: string | null;   // last_event_at from the stored source_health, if any
}
interface SourceAssessment {
  source: string; side: 'processor' | 'ledger';
  last_event_at: string | null; typical_gap_seconds: number | null;
  event_count: number; status: 'healthy' | 'silent';
}
function assessSources(sources: SourceInput[], now: Date, opts?: Partial<Thresholds>): SourceAssessment[];
```
For each source:
- `event_count = timestamps.length`.
- `last_event_at = max(timestamps) ?? priorLastEventAt` — the true most-recent
  receipt. Carrying the prior value is what lets a source that's gone **fully
  dark** (zero events in the lookback) still be judged, using its old last-seen.
- `gap` = if `event_count ≥ minEvents`, the freshly-learned **90th-percentile**
  of consecutive inter-event gaps over the sorted timestamps (robust to bursty
  and daily feeds — a normal daily quiet period sits *below* the 90th percentile,
  so it doesn't trip); **else** fall back to `priorGapSeconds` (the last learned
  cadence). Returned as `typical_gap_seconds` so it persists as next run's prior.
- If `gap == null || last_event_at == null` → `status='healthy'`. This is the
  **grace period for a source with no baseline at all** — never judged silent
  until it has either enough current history or a previously-learned cadence.
  (Critically: an *established* source with a stored `priorGapSeconds` is NOT
  graced just because its current window is now empty — that's exactly the
  "feed died" case we must catch.)
- Else `silent` when `now − last_event_at > max(factor × gap, floor)`.

Thresholds (named constants in `DEFAULTS`, tunable):
`factor = 3`, `floor = 2h`, `minEvents = 10`, `lookbackDays = 30`.

Pure, no I/O — fully unit-testable, like `findSuspects`.

### DB wrapper

`assessSourceHealth(db, workspaceId, environment, now)` (best-effort — a failure
never fails the reconcile run):
1. Load the stored `source_health` rows for this (workspace, environment) — they
   supply each source's `priorGapSeconds` / `priorLastEventAt` and prior status.
2. Discover candidate sources: distinct `financial_events.source` over the
   lookback, plus `'ledger'` if `ledger_entries` has any row over the lookback,
   **plus every source already in `source_health`** (so a source that's gone
   fully dark keeps being evaluated, not silently forgotten).
3. For each candidate, load its `created_at` timestamps over the lookback
   (bounded — cap at the most recent 1000 per source), and attach its prior
   gap/last-seen from step 1.
4. Call `assessSources(...)`.
5. Upsert each assessment into `source_health` (on conflict
   `workspace_id,environment,source`), and drive transitions vs. the stored row
   (see below).

## State transitions + delivery

Compared against the stored `source_health.status`:

- **healthy → silent:** set `status='silent'`, `silent_since=now`; **notify once**
  and stamp `notified_at`.
- **silent → healthy** (data resumed): set `status='healthy'`, clear
  `silent_since`, set `resolved_at=now`; send a reassuring **resumed** note.
- **no change:** just refresh `last_event_at` / `typical_gap` / `event_count`.

Notifications reuse `notification_prefs.incident_email` recipients and `sendMail`
+ the Slack webhook, exactly like the incident and suspect-deploy senders.

Message shapes:
> 🔕 **Source silent: `stripe` (production)** — last event 6h ago, normally ~every 15m.

> ✅ **`stripe` (production) resumed** — receiving events again.

## UI

### Integrations page — "Source health" section

A new section on the existing Integrations page (active-environment scoped),
listing each `source_health` row: source, side, **last seen** (relative time),
**learned cadence** (`typical_gap_seconds` humanized, or "learning…" when
`event_count < minEvents`), and a **status pill** (healthy / silent). Silent
rows are visually highlighted. Read via the RLS-scoped client (members can read).

### Overview banner

When any source in the active environment is `silent`, Overview shows a banner
naming them and linking to Integrations. **No manual dismiss** — it clears
automatically when the source resumes (a live state, not a finding to triage).

## Permissions

- Viewing source health / the banner: any workspace member (RLS `select`).
- No user write actions in v1 (no dismiss, no config) — the only writer is the
  reconcile service role.

## Testing

- **Pure `assessSources` unit tests:** a source silent past its threshold flags;
  a source within its cadence stays healthy; a brand-new source with no baseline
  (few events, no `priorGapSeconds`) is never flagged (grace period); **an
  established source gone fully dark (empty current window but a stored
  `priorGapSeconds` + old `priorLastEventAt`) IS flagged silent** (the case the
  grace period must not swallow); the `floor` prevents a too-early alert on a
  chatty feed; a resumed source (recent `last_event_at`) reads healthy; the
  90th-percentile tolerates a normal daily quiet period without flagging.
- **DB-wrapper mock test:** healthy→silent upserts `status='silent'` +
  `notified_at` and notifies once; a second run on an already-silent source does
  **not** re-notify; silent→healthy sets `resolved_at` and sends the resumed
  note.
- **Migration** applies cleanly locally.
- **Manual e2e** (local Supabase): seed a source with a steady `created_at`
  cadence then a gap → run reconcile → a `source_health` row flips to `silent`
  with a notification and shows on Integrations + the Overview banner; add a new
  event → next run resolves it.

## Rollout / follow-ups (not v1)

- Per-source configured expected-cadence override.
- Muting a known-intermittent source.
- A toggle to suppress "resumed" notifications.
- Superdashboard (operator) cross-tenant source-health view.
