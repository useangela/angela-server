# Silent-Source Detection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect when a data feed (a processor source or the ledger) goes silent and alert the operator, auto-resolving when data resumes.

**Architecture:** A `source_health` state table is upserted every hourly reconcile sweep. A pure `assessSources` learns each source's normal cadence (90th-percentile inter-event gap, measured on `created_at`) and flags it silent when the current gap exceeds `max(factor × cadence, floor)`; an established source that's gone fully dark is judged against its previously-learned cadence, while a brand-new source with no baseline is graced. Status transitions push a notification (silent) or a resume note, and drive a "Source health" section on Integrations + an Overview banner. Mirrors Suspect Deploy's shape (sweep post-step → pure detector → persisted state → push + passive UI). No SDK/ingest change.

**Tech Stack:** TypeScript, Supabase Postgres (SQL migrations), SST/Lambda reconcile service, Next.js 14 (App Router server components) web app, Vitest.

## Global Constraints

- Detection is measured on **`created_at`** (when data was received), never `occurred_at` — a source can send backdated events; silence is about the feed dying.
- Thresholds (starting values, keep as named constants in `DEFAULTS`): `factor = 3`, `floorSeconds = 7200` (2h), `minEvents = 10`, `lookbackDays = 30`.
- Cadence = the **90th-percentile** of consecutive inter-event gaps (nearest-rank).
- Grace period (`status='healthy'`) applies ONLY to a source with no baseline at all — no fresh cadence (fewer than `minEvents` events) AND no stored `priorGapSeconds`. An established source with a stored `priorGapSeconds` that's gone dark MUST be judged (that's the "feed died" case).
- Notifications reuse `notification_prefs.incident_email` recipients + `sendMail` (and the Slack webhook), exactly like the incident and suspect-deploy senders.
- Detection is best-effort: a failure never fails the reconcile run.
- Follow existing patterns: reconcile pure logic is a `*.ts` module unit-tested like `engine.test.ts`/`suspect.test.ts`; web tasks are gated by `pnpm --filter @angela/web typecheck` + `build` (no web component test runner).
- Migrations are sequential; the next number is `0023`.
- Money is not involved here — no `BigInt` concerns; all quantities are timestamps/counts.

---

### Task 1: Migration — `source_health` table

**Files:**
- Create: `supabase/migrations/0023_source_health.sql`

**Interfaces:**
- Produces: table `source_health(id, workspace_id, environment, source, side, last_event_at, typical_gap_seconds, event_count, status, silent_since, notified_at, resolved_at, updated_at)`, unique `uq_source_health (workspace_id, environment, source)`.

- [ ] **Step 1: Write the migration**

Create `supabase/migrations/0023_source_health.sql`:

```sql
-- Silent-source detection: per-source learned health state.
--
-- One row per (workspace, environment, source), upserted every reconcile sweep.
-- Doubles as the detector's state and the Integrations "Source health" board.
-- 'source' is a processor source (financial_events.source) or the synthetic
-- 'ledger' feed. Silence is learned adaptively from each source's cadence.

create table source_health (
  id                  uuid primary key default gen_random_uuid(),
  workspace_id        uuid not null references workspaces(id) on delete cascade,
  environment         text not null,
  source              text not null,               -- 'stripe' | 'custom' | … | 'ledger'
  side                text not null check (side in ('processor', 'ledger')),
  last_event_at       timestamptz,                 -- most recent received event (created_at)
  typical_gap_seconds numeric,                     -- learned cadence (90th-pct inter-event gap)
  event_count         integer not null default 0,  -- events over the lookback
  status              text not null default 'healthy' check (status in ('healthy', 'silent')),
  silent_since        timestamptz,
  notified_at         timestamptz,
  resolved_at         timestamptz,
  updated_at          timestamptz not null default now(),
  constraint uq_source_health unique (workspace_id, environment, source)
);
create index idx_source_health on source_health (workspace_id, environment, status);

grant all on source_health to service_role;
alter table source_health enable row level security;
create policy source_health_read on source_health
  for select using (workspace_id in (select auth_workspace_ids()));
grant select on source_health to authenticated;
```

- [ ] **Step 2: Apply + verify**

Run: `supabase db reset 2>&1 | tail -4`
Expected: ends with `Finished supabase db reset` and `Applying migration 0023_source_health.sql...` appears with no error.

- [ ] **Step 3: Verify schema**

Run:
```bash
PGPASSWORD=postgres psql -h 127.0.0.1 -p 54322 -U postgres -d postgres -c "\d source_health" | grep -E "workspace_id|source|side|typical_gap_seconds|status|uq_source_health"
```
Expected: shows the columns and the `uq_source_health` unique constraint.

- [ ] **Step 4: Commit**

```bash
git add supabase/migrations/0023_source_health.sql
git commit -m "feat(db): source_health table for silent-source detection"
```

---

### Task 2: Pure `assessSources` detector

**Files:**
- Create: `services/reconcile/src/source-health.ts`
- Test: `services/reconcile/src/source-health.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface SourceInput { source: string; side: "processor" | "ledger"; timestamps: string[]; priorGapSeconds?: number | null; priorLastEventAt?: string | null; }
  export interface SourceAssessment { source: string; side: "processor" | "ledger"; last_event_at: string | null; typical_gap_seconds: number | null; event_count: number; status: "healthy" | "silent"; }
  export interface Thresholds { factor: number; floorSeconds: number; minEvents: number; lookbackDays: number; }
  export const DEFAULTS: Thresholds;
  export function assessSources(sources: SourceInput[], now: Date, opts?: Partial<Thresholds>): SourceAssessment[];
  ```

- [ ] **Step 1: Write the failing test**

Create `services/reconcile/src/source-health.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { assessSources } from "./source-health";

const NOW = new Date(Date.UTC(2026, 5, 1, 12, 0, 0));
// `count` events spaced `gapMin` apart, the most recent one `lastAgoMin` ago.
function steady(gapMin: number, count: number, lastAgoMin: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(new Date(NOW.getTime() - (lastAgoMin + i * gapMin) * 60000).toISOString());
  return out;
}
const one = (over: Partial<any> = {}) => ({ source: "stripe", side: "processor" as const, timestamps: [] as string[], ...over });

describe("assessSources", () => {
  it("stays healthy within the learned cadence", () => {
    const [a] = assessSources([one({ timestamps: steady(15, 20, 10) })], NOW);
    expect(a!.status).toBe("healthy");
    expect(a!.typical_gap_seconds).toBeGreaterThan(0);
    expect(a!.event_count).toBe(20);
  });

  it("flags silent when the gap exceeds factor×cadence and the floor", () => {
    const [a] = assessSources([one({ timestamps: steady(15, 20, 200) })], NOW); // last event 200min ago > 2h floor
    expect(a!.status).toBe("silent");
  });

  it("graces a brand-new source with no baseline (few events, no prior)", () => {
    const [a] = assessSources([one({ timestamps: steady(15, 5, 5000) })], NOW); // 5 events (<minEvents), long ago
    expect(a!.status).toBe("healthy");
    expect(a!.typical_gap_seconds).toBeNull();
  });

  it("flags an established source gone fully dark, using its prior cadence", () => {
    const priorLast = new Date(NOW.getTime() - 500 * 60000).toISOString(); // last seen 500min ago
    const [a] = assessSources([one({ timestamps: [], priorGapSeconds: 900, priorLastEventAt: priorLast })], NOW);
    expect(a!.status).toBe("silent");
    expect(a!.last_event_at).toBe(priorLast);
    expect(a!.typical_gap_seconds).toBe(900);
  });

  it("respects the floor for a chatty feed (brief silence stays healthy)", () => {
    const [a] = assessSources([one({ timestamps: steady(2, 30, 60) })], NOW); // every 2min, last 1h ago (<2h floor)
    expect(a!.status).toBe("healthy");
    const [b] = assessSources([one({ timestamps: steady(2, 30, 180) })], NOW); // last 3h ago (>2h floor)
    expect(b!.status).toBe("silent");
  });

  it("tolerates a normal daily quiet period via the 90th percentile", () => {
    // 10 days, 3 events/day 1min apart, days 24h apart; last event 24h ago.
    const ts: string[] = [];
    for (let d = 0; d < 10; d++) for (let i = 0; i < 3; i++) ts.push(new Date(NOW.getTime() - (d * 24 * 60 + i) * 60000).toISOString());
    const [a] = assessSources([one({ timestamps: ts })], NOW);
    expect(a!.status).toBe("healthy"); // 24h silence < factor × ~24h daily-gap p90
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run services/reconcile/src/source-health.test.ts`
Expected: FAIL — cannot find module `./source-health`.

- [ ] **Step 3: Implement `assessSources`**

Create `services/reconcile/src/source-health.ts`:

```ts
// Adaptive silent-source detection. Pure assessor: given each source's recent
// receipt timestamps (created_at) plus its previously-learned cadence, decide
// healthy vs silent. No I/O — unit-tested. The DB wrapper (below, added in a
// later task) loads the data and persists/notifies.

export interface SourceInput {
  source: string;
  side: "processor" | "ledger";
  timestamps: string[];             // created_at ISO strings over the lookback
  priorGapSeconds?: number | null;  // typical_gap_seconds from the stored row
  priorLastEventAt?: string | null; // last_event_at from the stored row
}
export interface SourceAssessment {
  source: string;
  side: "processor" | "ledger";
  last_event_at: string | null;
  typical_gap_seconds: number | null;
  event_count: number;
  status: "healthy" | "silent";
}
export interface Thresholds {
  factor: number;
  floorSeconds: number;
  minEvents: number;
  lookbackDays: number;
}
export const DEFAULTS: Thresholds = { factor: 3, floorSeconds: 2 * 3600, minEvents: 10, lookbackDays: 30 };

/** 90th-percentile of consecutive inter-event gaps (seconds), nearest-rank. */
function p90Gap(sortedMs: number[]): number | null {
  if (sortedMs.length < 2) return null;
  const gaps: number[] = [];
  for (let i = 1; i < sortedMs.length; i++) gaps.push((sortedMs[i]! - sortedMs[i - 1]!) / 1000);
  gaps.sort((a, b) => a - b);
  const rank = Math.ceil(0.9 * gaps.length); // 1-based nearest-rank
  return gaps[Math.min(rank, gaps.length) - 1]!;
}

export function assessSources(
  sources: SourceInput[],
  now: Date,
  opts: Partial<Thresholds> = {},
): SourceAssessment[] {
  const t = { ...DEFAULTS, ...opts };
  const nowMs = now.getTime();

  return sources.map((s) => {
    const times = s.timestamps
      .map((iso) => Date.parse(iso))
      .filter((n) => !Number.isNaN(n))
      .sort((a, b) => a - b);
    const eventCount = times.length;

    // Most-recent receipt: this window's max, else the prior stored last-seen
    // (so a source with an empty window is still judged against its history).
    const priorLastMs = s.priorLastEventAt != null ? Date.parse(s.priorLastEventAt) : NaN;
    const lastMs = times.length ? times[times.length - 1]! : Number.isNaN(priorLastMs) ? null : priorLastMs;
    const lastEventAt = lastMs != null ? new Date(lastMs).toISOString() : null;

    // Learn a fresh cadence when there's enough history; else fall back to the
    // previously-learned one. Grace (null gap) only when neither exists.
    const gap = eventCount >= t.minEvents ? p90Gap(times) : (s.priorGapSeconds ?? null);

    let status: "healthy" | "silent" = "healthy";
    if (gap != null && lastMs != null) {
      const thresholdMs = Math.max(t.factor * gap, t.floorSeconds) * 1000;
      if (nowMs - lastMs > thresholdMs) status = "silent";
    }

    return {
      source: s.source,
      side: s.side,
      last_event_at: lastEventAt,
      typical_gap_seconds: gap,
      event_count: eventCount,
      status,
    };
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run services/reconcile/src/source-health.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add services/reconcile/src/source-health.ts services/reconcile/src/source-health.test.ts
git commit -m "feat(reconcile): pure assessSources adaptive silent-source detector"
```

---

### Task 3: DB wrapper, sweep wiring & notification

**Files:**
- Modify: `services/reconcile/src/source-health.ts` (add `assessSourceHealth` + `notifySourceHealth` + `humanizeGap`)
- Modify: `services/reconcile/src/handler.ts` (call it in the sweep)
- Test: `services/reconcile/src/source-health.test.ts` (add a mock-db wiring test)

**Interfaces:**
- Consumes: `assessSources` (Task 2); a Supabase-like `db`; `sendMail`, `log`, `toFinError` from `@angela/shared`.
- Produces: `export async function assessSourceHealth(db, workspaceId, environment, now): Promise<void>` — loads sources + prior state, assesses, upserts `source_health`, and notifies on healthy↔silent transitions.

- [ ] **Step 1: Write the failing test**

Add to `services/reconcile/src/source-health.test.ts`:

```ts
import { assessSourceHealth } from "./source-health";

// Minimal Supabase-shaped fake: from(table) returns a thenable builder whose
// terminal result is data[table]; captures upserts.
function fakeDb(data: Record<string, any[]>, captured: Record<string, any[]>) {
  const builder = (table: string) => {
    let op = "select";
    const b: any = {
      _rows: data[table] ?? [],
      select() { return b; }, eq() { return b; }, gte() { return b; }, order() { return b; }, limit() { return b; },
      upsert(v: any) { op = "upsert"; (captured[`${table}.upsert`] ??= []).push(v); return b; },
      then(res: any) { return Promise.resolve({ data: op === "select" ? b._rows : null, error: null }).then(res); },
    };
    return b;
  };
  return { from: builder, auth: { admin: { getUserById: async () => ({ data: { user: { email: "ops@example.com" } } }) } } };
}

const iso = (agoMin: number) => new Date(Date.UTC(2026, 5, 1, 12, 0, 0) - agoMin * 60000).toISOString();
const NOW2 = new Date(Date.UTC(2026, 5, 1, 12, 0, 0));

describe("assessSourceHealth", () => {
  it("flags a gone-dark source silent, upserts silent_since + notified_at", async () => {
    const captured: Record<string, any[]> = {};
    const db = fakeDb({
      // prior: stripe learned a 900s cadence, last seen 500min ago, currently healthy
      source_health: [{ source: "stripe", side: "processor", typical_gap_seconds: 900, last_event_at: iso(500), status: "healthy" }],
      financial_events: [],   // empty current window → gone dark
      ledger_entries: [],
      notification_prefs: [], // no email attempted in a unit test
    } as any, captured);

    await assessSourceHealth(db as any, "ws_1", "production", NOW2);

    const up = (captured["source_health.upsert"] ?? []).find((r) => r.source === "stripe");
    expect(up).toMatchObject({ workspace_id: "ws_1", environment: "production", source: "stripe", status: "silent" });
    expect(up.silent_since).toBeTruthy();
    expect(up.notified_at).toBeTruthy();
  });

  it("does not re-stamp notified_at for an already-silent source", async () => {
    const captured: Record<string, any[]> = {};
    const db = fakeDb({
      source_health: [{ source: "stripe", side: "processor", typical_gap_seconds: 900, last_event_at: iso(500), status: "silent" }],
      financial_events: [], ledger_entries: [], notification_prefs: [],
    } as any, captured);

    await assessSourceHealth(db as any, "ws_1", "production", NOW2);

    const up = (captured["source_health.upsert"] ?? []).find((r) => r.source === "stripe");
    expect(up.status).toBe("silent");
    expect("notified_at" in up).toBe(false); // unchanged → not in the upsert payload
  });

  it("resolves a source that resumed, setting resolved_at", async () => {
    const captured: Record<string, any[]> = {};
    // prior silent; current window has fresh, dense events → healthy again
    const fresh: any[] = [];
    // rows carry BOTH source (for the distinct-source query) and created_at (for
    // the per-source timestamp query) — the fake serves the same rows to both.
    for (let i = 0; i < 20; i++) fresh.push({ source: "stripe", created_at: iso(i) }); // most recent 0min ago
    const db = fakeDb({
      source_health: [{ source: "stripe", side: "processor", typical_gap_seconds: 900, last_event_at: iso(500), status: "silent" }],
      financial_events: fresh, ledger_entries: [], notification_prefs: [],
    } as any, captured);

    await assessSourceHealth(db as any, "ws_1", "production", NOW2);

    const up = (captured["source_health.upsert"] ?? []).find((r) => r.source === "stripe");
    expect(up.status).toBe("healthy");
    expect(up.resolved_at).toBeTruthy();
    expect(up.silent_since).toBeNull();
  });
});
```

Note: the fake's `financial_events` rows are returned for BOTH the distinct-source query and the per-source timestamp query (the fake ignores column/filter args). In the "resolved" test the 20 `financial_events` rows therefore act as stripe's timestamps, which is what makes it read healthy.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run services/reconcile/src/source-health.test.ts -t assessSourceHealth`
Expected: FAIL — `assessSourceHealth is not a function`.

- [ ] **Step 3: Implement `assessSourceHealth` + helpers**

Append to `services/reconcile/src/source-health.ts` (add the import line at the very top of the file):

```ts
import { sendMail, log, toFinError } from "@angela/shared";
```

```ts
const DAY_MS = 86_400_000;

/** Humanize a cadence for display: "~every 15m" / "~every 2h" / "~every 3d". */
export function humanizeGap(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "learning…";
  if (seconds < 90 * 60) return `~every ${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 36 * 3600) return `~every ${Math.round(seconds / 3600)}h`;
  return `~every ${Math.round(seconds / 86400)}d`;
}

/**
 * Assess every source for one (workspace, environment), persist health, and
 * notify on healthy↔silent transitions. Best-effort — never fails the run.
 */
export async function assessSourceHealth(
  db: any,
  workspaceId: string,
  environment: string,
  now: Date,
): Promise<void> {
  try {
    const lookbackStart = new Date(now.getTime() - DEFAULTS.lookbackDays * DAY_MS).toISOString();

    // 1. Prior state — supplies priorGap/priorLastEventAt and prior status.
    const priorRes = await db
      .from("source_health")
      .select("source,side,typical_gap_seconds,last_event_at,status")
      .eq("workspace_id", workspaceId)
      .eq("environment", environment);
    const prior = new Map<string, any>(((priorRes.data ?? []) as any[]).map((r) => [r.source, r]));

    // 2. Candidate sources: distinct processor sources over the lookback, the
    //    'ledger' feed if present, plus every source already tracked (so a fully
    //    dark source is still evaluated).
    //    ponytail: the distinct-source scan pulls the `source` column over the
    //    lookback; swap for an RPC/materialized distinct if it gets heavy.
    const srcRes = await db
      .from("financial_events")
      .select("source")
      .eq("workspace_id", workspaceId)
      .eq("environment", environment)
      .gte("created_at", lookbackStart);
    const procSources = new Set<string>(((srcRes.data ?? []) as { source: string }[]).map((r) => r.source));

    const ledgRes = await db
      .from("ledger_entries")
      .select("id")
      .eq("workspace_id", workspaceId)
      .eq("environment", environment)
      .gte("created_at", lookbackStart)
      .limit(1);
    const hasLedger = ((ledgRes.data ?? []) as any[]).length > 0;

    const candidates: { source: string; side: "processor" | "ledger" }[] = [];
    for (const s of procSources) candidates.push({ source: s, side: "processor" });
    if (hasLedger || prior.get("ledger")) candidates.push({ source: "ledger", side: "ledger" });
    for (const [src, row] of prior) {
      if (!candidates.some((c) => c.source === src)) candidates.push({ source: src, side: row.side });
    }
    if (candidates.length === 0) return;

    // 3. Per-source recent timestamps (bounded).
    const inputs: SourceInput[] = [];
    for (const c of candidates) {
      const table = c.side === "ledger" ? "ledger_entries" : "financial_events";
      let q = db
        .from(table)
        .select("created_at")
        .eq("workspace_id", workspaceId)
        .eq("environment", environment)
        .gte("created_at", lookbackStart)
        .order("created_at", { ascending: false })
        .limit(1000);
      if (c.side === "processor") q = q.eq("source", c.source);
      const tsRes = await q;
      const p = prior.get(c.source);
      inputs.push({
        source: c.source,
        side: c.side,
        timestamps: ((tsRes.data ?? []) as { created_at: string }[]).map((r) => r.created_at),
        priorGapSeconds: p?.typical_gap_seconds ?? null,
        priorLastEventAt: p?.last_event_at ?? null,
      });
    }

    // 4. Assess + 5. persist/notify transitions.
    const assessments = assessSources(inputs, now);
    const nowIso = now.toISOString();
    for (const a of assessments) {
      const p = prior.get(a.source);
      const wasSilent = p?.status === "silent";
      const nowSilent = a.status === "silent";
      const row: any = {
        workspace_id: workspaceId,
        environment,
        source: a.source,
        side: a.side,
        last_event_at: a.last_event_at,
        typical_gap_seconds: a.typical_gap_seconds,
        event_count: a.event_count,
        status: a.status,
        updated_at: nowIso,
      };
      if (!wasSilent && nowSilent) {
        row.silent_since = nowIso;
        row.notified_at = nowIso;
      } else if (wasSilent && !nowSilent) {
        row.silent_since = null;
        row.resolved_at = nowIso;
      }
      await db.from("source_health").upsert(row, { onConflict: "workspace_id,environment,source" });

      if (!wasSilent && nowSilent) await notifySourceHealth(db, workspaceId, environment, a, "silent", now);
      else if (wasSilent && !nowSilent) await notifySourceHealth(db, workspaceId, environment, a, "resumed", now);
    }
  } catch (err) {
    log.warn("source-health assessment failed (run unaffected)", {
      err: toFinError(err),
      workspace_id: workspaceId,
    });
  }
}

async function notifySourceHealth(
  db: any,
  workspaceId: string,
  environment: string,
  a: SourceAssessment,
  kind: "silent" | "resumed",
  now: Date,
): Promise<void> {
  const prefs = await db
    .from("notification_prefs")
    .select("user_id")
    .eq("workspace_id", workspaceId)
    .eq("incident_email", true);
  const subs = (prefs.data ?? []) as { user_id: string }[];
  if (subs.length === 0) return;

  const cadence = humanizeGap(a.typical_gap_seconds);
  const agoMin = a.last_event_at ? Math.round((now.getTime() - Date.parse(a.last_event_at)) / 60000) : null;
  const ago = agoMin == null ? "unknown" : agoMin < 90 ? `${agoMin}m` : `${Math.round(agoMin / 60)}h`;

  const subject =
    kind === "silent"
      ? `🔕 Source silent: ${a.source} (${environment})`
      : `✅ ${a.source} resumed (${environment})`;
  const html =
    kind === "silent"
      ? `<p>🔕 <strong>${a.source}</strong> (${environment}) has gone silent — last event ${ago} ago, normally ${cadence}.</p>`
      : `<p>✅ <strong>${a.source}</strong> (${environment}) is receiving events again.</p>`;

  for (const s of subs) {
    const u = await db.auth.admin.getUserById(s.user_id);
    const to = u.data.user?.email;
    if (to) await sendMail({ to, subject, html });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run services/reconcile/src/source-health.test.ts`
Expected: PASS (6 pure + 3 wrapper = 9 tests).

- [ ] **Step 5: Wire into the sweep**

In `services/reconcile/src/handler.ts`, add the import near the other local imports:

```ts
import { assessSourceHealth } from "./source-health.js";
```

In `runSweep`, immediately after the existing `await detectSuspectDeploys(db, w.id, environment, new Date());` line (inside the per-environment loop), add:

```ts
        await assessSourceHealth(db, w.id, environment, new Date());
```

- [ ] **Step 6: Typecheck, full reconcile suite, commit**

Run: `pnpm --filter @angela/reconcile typecheck && npx vitest run services/reconcile/src/`
Expected: typecheck clean; `engine.test.ts` + `suspect.test.ts` + `source-health.test.ts` all pass.

```bash
git add services/reconcile/src/source-health.ts services/reconcile/src/source-health.test.ts services/reconcile/src/handler.ts
git commit -m "feat(reconcile): assess + persist + notify source health in the sweep"
```

---

### Task 4: Web — Source health on Integrations + Overview banner

**Files:**
- Create: `apps/web/app/(dashboard)/_components/SourceHealth.tsx`
- Modify: `apps/web/app/(dashboard)/integrations/page.tsx` (render the section)
- Modify: `apps/web/app/(dashboard)/page.tsx` (Overview banner)
- Modify: `apps/web/app/globals.css` (styles)

**Interfaces:**
- Consumes: `getActiveWorkspace`, `getActiveEnvironment` from `@/lib/workspace`; `createClient` from `@/lib/supabase/server`.
- Produces: `SourceHealth` server component + a `getSilentSources(workspaceId, environment)` helper for the Overview banner.

- [ ] **Step 1: Write the SourceHealth component + helper**

Create `apps/web/app/(dashboard)/_components/SourceHealth.tsx`:

```tsx
import { createClient } from "@/lib/supabase/server";

interface Row {
  source: string;
  side: string;
  last_event_at: string | null;
  typical_gap_seconds: number | null;
  status: string;
}

function humanizeGap(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "learning…";
  if (seconds < 90 * 60) return `~every ${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 36 * 3600) return `~every ${Math.round(seconds / 3600)}h`;
  return `~every ${Math.round(seconds / 86400)}d`;
}
function ago(iso: string | null): string {
  if (!iso) return "never";
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return "just now";
  if (min < 90) return `${min}m ago`;
  if (min < 36 * 60) return `${Math.round(min / 60)}h ago`;
  return `${Math.round(min / 1440)}d ago`;
}

export async function getSilentSources(workspaceId: string, environment: string): Promise<string[]> {
  const supabase = createClient();
  const { data } = await supabase
    .from("source_health")
    .select("source")
    .eq("workspace_id", workspaceId)
    .eq("environment", environment)
    .eq("status", "silent");
  return ((data ?? []) as { source: string }[]).map((r) => r.source);
}

export default async function SourceHealth({ workspaceId, environment }: { workspaceId: string; environment: string }) {
  const supabase = createClient();
  const { data } = await supabase
    .from("source_health")
    .select("source,side,last_event_at,typical_gap_seconds,status")
    .eq("workspace_id", workspaceId)
    .eq("environment", environment)
    .order("status", { ascending: true }) // 'healthy' < 'silent' — silent sorts last; we reverse below
    .order("source");
  const rows = ((data ?? []) as Row[]).sort((a, b) => (a.status === "silent" ? -1 : b.status === "silent" ? 1 : 0));

  return (
    <>
      <div className="section-title">Source health</div>
      {rows.length === 0 ? (
        <p className="empty">No sources seen yet in {environment}. Health appears once data starts flowing.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Source</th><th>Side</th><th>Last event</th><th>Cadence</th><th>Status</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.source}>
                  <td><span className="idcode">{r.source}</span></td>
                  <td className="muted small">{r.side}</td>
                  <td className="muted mono small">{ago(r.last_event_at)}</td>
                  <td className="muted small">{humanizeGap(r.typical_gap_seconds)}</td>
                  <td>
                    <span className={`status ${r.status === "silent" ? "status-ignored" : "status-resolved"}`}>
                      {r.status === "silent" ? "silent" : "healthy"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
```

Note: `.status`, `.status-resolved`, `.status-ignored`, `.idcode`, `.table-wrap`, `.empty`, `.section-title` are existing global classes (used by the developers/ledger pages). Reuse them — do not invent new status styles.

- [ ] **Step 2: Render the section on Integrations**

In `apps/web/app/(dashboard)/integrations/page.tsx`, add imports:

```tsx
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import SourceHealth from "../_components/SourceHealth";
```

(The file already imports `getActiveWorkspace`; add `getActiveEnvironment` to that import and add the `SourceHealth` import.) Inside the default export, after the existing `const ws = await getActiveWorkspace();` guard, compute the environment and render the section as the FIRST block of the page body (above the existing providers/destinations markup):

```tsx
  const environment = ws ? await getActiveEnvironment(ws.id) : "production";
```

Then, immediately inside the returned fragment (before the first existing section), render:

```tsx
      {ws && <SourceHealth workspaceId={ws.id} environment={environment} />}
```

(Match the file's existing return structure — if it returns a `<>…</>` fragment, put this as the first child; if it returns a single root element, wrap so the section sits above the current content. Keep the existing providers/destinations markup unchanged.)

- [ ] **Step 3: Add the Overview banner**

In `apps/web/app/(dashboard)/page.tsx`, add imports:

```tsx
import { getSilentSources } from "./_components/SourceHealth";
```

After the existing `const environment = await getActiveEnvironment(ws.id);` line, add:

```tsx
  const silentSources = await getSilentSources(ws.id, environment);
```

Immediately after the opening `<>` of the returned fragment (alongside/near the existing `SuspectCallouts`), render a banner when any source is silent:

```tsx
      {silentSources.length > 0 && (
        <div className="silent-banner">
          🔕 {silentSources.length === 1 ? "A source has" : `${silentSources.length} sources have`} gone silent in {environment}:{" "}
          <strong>{silentSources.join(", ")}</strong>. <a href="/integrations">Check source health →</a>
        </div>
      )}
```

- [ ] **Step 4: Add the banner style**

Append to `apps/web/app/globals.css`:

```css
/* ===== Silent-source banner ===== */
.silent-banner { background: var(--warn-bg); border: 1px solid var(--warn-border); color: var(--warn-ink); border-radius: 12px; padding: 12px 18px; margin-bottom: 20px; font-size: 13.5px; }
.silent-banner a { color: var(--warn-ink); font-weight: 600; }
```

(`--warn-bg`, `--warn-border`, `--warn-ink` are existing tokens.)

- [ ] **Step 5: Typecheck, build, commit**

Run: `pnpm --filter @angela/web typecheck && pnpm --filter @angela/web build 2>&1 | grep -E "error|✓ Compiled"`
Expected: typecheck clean; `✓ Compiled successfully`.

```bash
git add "apps/web/app/(dashboard)/_components/SourceHealth.tsx" "apps/web/app/(dashboard)/integrations/page.tsx" "apps/web/app/(dashboard)/page.tsx" apps/web/app/globals.css
git commit -m "feat(web): source-health section on Integrations + Overview silent-source banner"
```

---

### Task 5: End-to-end verification (manual)

**Files:** none (verification only)

- [ ] **Step 1: Bring up local infra**

Run: `supabase db reset` (applies through `0023`).

- [ ] **Step 2: Seed a source with a cadence then a gap; run reconcile**

Via psql, insert a workspace (active) and ~20 `financial_events` for `source='stripe'`, `environment='production'`, with `created_at` every ~15 minutes ending ~4 hours ago (so the last receipt is well past `max(3×15m, 2h) = 2h`). Then run `pnpm --filter @angela/reconcile once <workspaceId> production`.
Expected: a `source_health` row appears:
```bash
PGPASSWORD=postgres psql -h 127.0.0.1 -p 54322 -U postgres -d postgres -c "select source, side, status, typical_gap_seconds, silent_since is not null as flagged from source_health;"
```
Expected: `stripe | processor | silent`, a positive `typical_gap_seconds`, `flagged = t`.

- [ ] **Step 3: Resume + re-run**

Insert one fresh `stripe` `financial_events` row with `created_at = now()`, then `pnpm --filter @angela/reconcile once <workspaceId> production` again.
Expected: the `source_health` row flips to `status='healthy'`, `resolved_at` set.

- [ ] **Step 4: UI**

Run the web app, open **Integrations** (production env): the "Source health" section lists `stripe` with its cadence, last-event, and status; while silent, the **Overview** page shows the silent-source banner; after resume both clear.

- [ ] **Step 5: Full sweep**

Run: `pnpm -r typecheck && npx vitest run services/reconcile`
Expected: all green.

---

## Notes for the implementer

- The detector reads `created_at` on both `financial_events` and `ledger_entries` (both columns exist); do NOT switch to `occurred_at` — silence is about receipt time.
- The `'ledger'` source is synthetic (`side='ledger'`) — `ledger_entries` has no `source` column; the whole table is one feed.
- Grace applies only to a source with neither enough current history NOR a stored `priorGapSeconds`; an established source gone dark is judged against its prior cadence (there's a test for it).
- Best-effort: `assessSourceHealth` swallows its own errors; the sweep call site also sits inside the per-env try — a failure never fails reconciliation.
- Follow-ups (out of scope): per-source configured cadence override; muting an intermittent source; a "resumed" notification toggle; superdashboard cross-tenant view.
