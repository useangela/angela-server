# Suspect Deploy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect when a code deploy regresses a reconciliation discrepancy type and surface the suspect release with its dollar impact.

**Architecture:** A `deploys` feed (SDK / API / dashboard) records timestamped release markers. After each hourly reconcile sweep, a pure detection function compares each incident type's rate in the window before vs after each deploy; material jumps become persisted `suspect_deploys` rows that push a notification and show as dismissable callouts. No per-event `release` tag — the marker timeline is the only new signal, so it works for webhook-only merchants too.

**Tech Stack:** TypeScript, Supabase Postgres (SQL migrations), SST/Lambda ingest + reconcile services, Next.js 14 (App Router, server actions) web app, Vitest, the `@fin-integrity/node` SDK (separate repo at `~/Desktop/fin-integrity-node`).

## Global Constraints

- Reconcile granularity is hourly; detection is hour-granular and needs volume — never fire below the volume guard.
- Money amounts are integer **minor units stored as strings**; sum with `BigInt`, never `Number`.
- Environment resolution for ingest is always `cleanEnvironment(x) ?? keyRow.env_slug ?? "production"`.
- Detection thresholds (starting values, keep as named constants): `FACTOR = 3`, `FLOOR = 0.01`, `MIN_AFTER_COUNT = 5`, `MIN_EVENTS = 20`, `LOOKBACK_DAYS = 7`, `MAX_WINDOW_DAYS = 14`.
- Rate is measured on the event's `occurred_at` (when money moved), never the incident's `created_at`.
- `release` validation: trimmed, 1–200 chars, no newline/tab, non-empty (more permissive than `cleanEnvironment`).
- Follow existing patterns: reconcile pure logic lives in a `*.ts` module unit-tested like `engine.test.ts`; web tasks are gated by `pnpm --filter @fin/web typecheck` + `build` (the web app has no component test runner).
- Migrations are sequential; the next number is `0022`.
- Node SDK changes live in the separate repo `~/Desktop/fin-integrity-node` and commit there.

---

### Task 1: Migration — `deploys` + `suspect_deploys` tables

**Files:**
- Create: `supabase/migrations/0022_suspect_deploy.sql`

**Interfaces:**
- Produces: tables `deploys(id, workspace_id, environment, release, deployed_at, source, created_by, created_at)` and `suspect_deploys(id, workspace_id, environment, deploy_id, incident_type, before_rate, after_rate, incident_count, impact jsonb, detected_at, notified_at, status)`; unique `uq_suspect (workspace_id, deploy_id, incident_type)`.

- [ ] **Step 1: Write the migration**

Create `supabase/migrations/0022_suspect_deploy.sql`:

```sql
-- Suspect Deploy: deploy markers + persisted suspect detections.
--
-- Deploys are timestamped release markers (SDK / API / dashboard). The reconcile
-- sweep compares each incident type's rate before vs after each marker; a
-- material jump becomes a suspect_deploys row (notified once, dismissable).

create table deploys (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  environment   text not null,
  release       text not null,
  deployed_at   timestamptz not null default now(),
  source        text not null default 'api' check (source in ('sdk', 'api', 'dashboard')),
  created_by    uuid references auth.users(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index idx_deploys_ws_env on deploys (workspace_id, environment, deployed_at desc);

create table suspect_deploys (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  environment    text not null,
  deploy_id      uuid not null references deploys(id) on delete cascade,
  incident_type  text not null,
  before_rate    numeric not null,
  after_rate     numeric not null,
  incident_count integer not null,
  impact         jsonb not null default '[]',   -- [{ "currency": "usd", "minor": "412000" }]
  detected_at    timestamptz not null default now(),
  notified_at    timestamptz,
  status         text not null default 'open' check (status in ('open', 'dismissed')),
  constraint uq_suspect unique (workspace_id, deploy_id, incident_type)
);
create index idx_suspect_ws_env on suspect_deploys (workspace_id, environment, status);

-- Services use the service role (RLS bypassed); the dashboard reads via RLS.
grant all on deploys to service_role;
grant all on suspect_deploys to service_role;
alter table deploys enable row level security;
alter table suspect_deploys enable row level security;

create policy deploys_read on deploys
  for select using (workspace_id in (select auth_workspace_ids()));
create policy suspect_read on suspect_deploys
  for select using (workspace_id in (select auth_workspace_ids()));
grant select on deploys to authenticated;
grant select on suspect_deploys to authenticated;
```

- [ ] **Step 2: Apply the migration and verify it fails-free**

Run: `supabase db reset 2>&1 | tail -5`
Expected: ends with `Finished supabase db reset` and the line `Applying migration 0022_suspect_deploy.sql...` appears with no error.

- [ ] **Step 3: Verify the schema**

Run:
```bash
PGPASSWORD=postgres psql -h 127.0.0.1 -p 54322 -U postgres -d postgres -c "\d deploys" -c "\d suspect_deploys" | grep -E "workspace_id|deployed_at|incident_type|uq_suspect|impact"
```
Expected: shows the `deploys` columns, the `suspect_deploys` columns, and the `uq_suspect` unique constraint.

- [ ] **Step 4: Commit**

```bash
git add supabase/migrations/0022_suspect_deploy.sql
git commit -m "feat(db): deploys + suspect_deploys tables for suspect deploy"
```

---

### Task 2: Ingest — `POST /v1/deploys` endpoint

**Files:**
- Modify: `services/ingest/src/handler.ts` (add `cleanRelease` + `recordDeploy`)
- Modify: `services/ingest/src/lambda.ts` (route `/v1/deploys`)
- Modify: `services/ingest/src/local.ts` (route `/v1/deploys`)
- Modify: `sst.config.ts` (add `POST /v1/deploys` route)
- Test: `services/ingest/src/handler.test.ts`

**Interfaces:**
- Consumes: `authenticate(db, authorization, "secret")` → `{ workspaceId, environment, keyId }` and `getDb()`, both already in `handler.ts`.
- Produces: `export async function recordDeploy(authorization, rawBody, headers): Promise<IngestResponse>` inserting a `deploys` row and returning `{ statusCode: 200, body: { id } }`.

- [ ] **Step 1: Write the failing test**

Add to `services/ingest/src/handler.test.ts` (the file already has the hoisted `h` mock with `state.args` capturing inserts, `KEY_ROW`, `SECRET_KEY`, `auth`). Add `"deploys.insert": { data: { id: "dep_1" }, error: null }` into the `beforeEach` `h.state.replies` object, then add:

```ts
import { recordDeploy } from "./handler";  // add to the existing import line

describe("recordDeploy", () => {
  const deployBody = (p: Record<string, unknown> = {}) =>
    JSON.stringify({ release: "v2.3.0", ...p });

  it("records a deploy and returns its id", async () => {
    const res = await recordDeploy(auth, deployBody(), {});
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ id: "dep_1" });
    expect(h.state.args["deploys.insert"]).toMatchObject({
      workspace_id: WS,
      release: "v2.3.0",
      environment: "test",   // KEY_ROW.env_slug
      source: "api",
    });
  });

  it("rejects a bad key with 401", async () => {
    h.state.replies["api_keys.select"] = { data: null, error: null };
    const res = await recordDeploy(auth, deployBody(), {});
    expect(res.statusCode).toBe(401);
  });

  it("rejects a blank release with 400", async () => {
    const res = await recordDeploy(auth, deployBody({ release: "   " }), {});
    expect(res.statusCode).toBe(400);
  });

  it("honours an explicit environment and source", async () => {
    await recordDeploy(auth, deployBody({ environment: "production", source: "sdk" }), {});
    expect(h.state.args["deploys.insert"]).toMatchObject({ environment: "production", source: "sdk" });
  });
});
```

Note: the mock `Q.insert(v)` must record args and support `.select().single()`. It already records `state.args["<table>.insert"]` and `single()` resolves `state.replies["deploys.insert"]`. No mock change needed beyond the reply entry.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run services/ingest/src/handler.test.ts -t recordDeploy`
Expected: FAIL — `recordDeploy is not a function` / import error.

- [ ] **Step 3: Implement `cleanRelease` + `recordDeploy`**

In `services/ingest/src/handler.ts`, add near the top-level helpers (after `registerEnvironments`):

```ts
/** Release labels are free-form (git SHA, "v2.3.0") but bounded so they stay
 *  usable as a display value. Returns the cleaned label, or null if unusable. */
export function cleanRelease(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!v || v.length > 200 || /[\n\t]/.test(v)) return null;
  return v;
}
```

Add the handler (mirror the shape of `ingestClientEvents` — its own `contextFromHeaders` + `withContext` wrapper). Place it after `ingestClientEvents`:

```ts
export async function recordDeploy(
  authorization: string | undefined,
  rawBody: string,
  headers: Record<string, string | string[] | undefined> = {},
): Promise<IngestResponse> {
  const ctx = contextFromHeaders(headers, { service: "ingest", route: "/v1/deploys" });
  return withContext(ctx, (bound) => runDeploy(bound, authorization, rawBody));
}

async function runDeploy(
  ctx: LogContext,
  authorization: string | undefined,
  rawBody: string,
): Promise<IngestResponse> {
  const respond = (statusCode: number, body: unknown): IngestResponse => ({
    statusCode,
    body,
    headers: { "x-request-id": ctx.request_id },
  });
  try {
    const db = getDb();
    const { workspaceId, environment: keyEnv } = await authenticate(db, authorization, "secret");

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new ValidationError("invalid_json", "invalid JSON", { bytes: rawBody.length });
    }
    const release = cleanRelease(payload?.release);
    if (!release) throw new ValidationError("invalid_release", "a non-empty release label is required");

    const environment = cleanEnvironment(payload?.environment) ?? keyEnv ?? "production";
    const source = payload?.source === "sdk" ? "sdk" : "api";
    const deployedAt =
      typeof payload?.deployed_at === "string" && !Number.isNaN(Date.parse(payload.deployed_at))
        ? new Date(payload.deployed_at).toISOString()
        : new Date().toISOString();

    const ins = await db
      .from("deploys")
      .insert({ workspace_id: workspaceId, environment, release, deployed_at: deployedAt, source })
      .select("id")
      .single();
    if (ins.error) throw fromPostgrestError(ins.error, { workspace_id: workspaceId, table: "deploys" });

    log.info("deploy recorded", { environment, release, source });
    return respond(200, { id: ins.data.id });
  } catch (err) {
    const [statusCode, body] = failure(err, ctx, Date.now());
    return respond(statusCode, body);
  }
}
```

(`failure`, `authenticate`, `cleanEnvironment`, `ValidationError`, `fromPostgrestError`, `contextFromHeaders`, `withContext`, `LogContext`, `getDb`, `log` are all already imported/defined in this file.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run services/ingest/src/handler.test.ts`
Expected: PASS (all existing + 4 new `recordDeploy` tests).

- [ ] **Step 5: Wire the routes**

In `services/ingest/src/lambda.ts`, replace the `isClient` branching. Change the import line to `import { ingest, ingestClientEvents, recordDeploy } from "./handler.js";` and replace the route decision + dispatch:

```ts
  const path = event.rawPath || event.requestContext?.http?.path || "";
  const route = path.startsWith("/v1/client-events")
    ? "/v1/client-events"
    : path.startsWith("/v1/deploys")
      ? "/v1/deploys"
      : "/v1/events";
  // …
  const ctx = contextFromHeaders(headers, { service: "ingest", route });
  return runWithContext(ctx, async () => {
    const startedAt = Date.now();
    try {
      const result =
        route === "/v1/client-events"
          ? await ingestClientEvents(headers.authorization, rawBody, headers)
          : route === "/v1/deploys"
            ? await recordDeploy(headers.authorization, rawBody, headers)
            : await ingest(headers.authorization, rawBody, headers);
      // …rest unchanged…
```

In `services/ingest/src/local.ts`, change the import to include `recordDeploy` and replace the `isClient` dispatch with the same three-way route on `req.url` (`/v1/deploys` → `recordDeploy(req.headers.authorization, body, req.headers)`), and add `/v1/deploys` to the `route` label used in `contextFromHeaders`.

In `sst.config.ts`, extend the ingest route loop:

```ts
    for (const route of ["POST /v1/events", "POST /v1/client-events", "POST /v1/deploys"]) {
```

- [ ] **Step 6: Typecheck and commit**

Run: `pnpm --filter @fin/ingest typecheck`
Expected: no output (success).

```bash
git add services/ingest/src/handler.ts services/ingest/src/lambda.ts services/ingest/src/local.ts services/ingest/src/handler.test.ts sst.config.ts
git commit -m "feat(ingest): POST /v1/deploys endpoint records deploy markers"
```

---

### Task 3: Node SDK — `recordDeploy`

**Files:** (repo `~/Desktop/fin-integrity-node`)
- Modify: `src/client.ts`
- Test: `test/deploy.test.ts`

**Interfaces:**
- Produces: `FinIntegrityClient.recordDeploy(release: string, opts?: { environment?: string; deployedAt?: string | Date }): Promise<void>` — POSTs `{ release, environment?, deployed_at?, source: "sdk" }` to `${endpoint}/v1/deploys` with `authorization: Bearer <apiKey>`; fail-open.

- [ ] **Step 1: Write the failing test**

Create `~/Desktop/fin-integrity-node/test/deploy.test.ts`:

```ts
import { describe, it, expect, vi, afterEach } from "vitest";
import { FinIntegrityClient } from "../src/client.js";

afterEach(() => vi.unstubAllGlobals());

function stubFetch() {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: "dep_1" }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

describe("recordDeploy", () => {
  it("POSTs the release to /v1/deploys with auth and source=sdk", async () => {
    const calls = stubFetch();
    const fi = new FinIntegrityClient({ apiKey: "fi_sk_live_x", endpoint: "https://ingest.example.com" });
    await fi.recordDeploy("v2.3.0", { environment: "production" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://ingest.example.com/v1/deploys");
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer fi_sk_live_x");
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body).toMatchObject({ release: "v2.3.0", environment: "production", source: "sdk" });
  });

  it("never throws when the network fails (fail-open)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const errors: unknown[] = [];
    const fi = new FinIntegrityClient({ apiKey: "fi_sk_live_x", onError: (e) => errors.push(e) });
    await expect(fi.recordDeploy("v2.3.0")).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it("ignores an unusable release without calling the network", async () => {
    const calls = stubFetch();
    const fi = new FinIntegrityClient({ apiKey: "fi_sk_live_x" });
    await fi.recordDeploy("   ");
    expect(calls).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/Desktop/fin-integrity-node && npx vitest run test/deploy.test.ts`
Expected: FAIL — `fi.recordDeploy is not a function`.

- [ ] **Step 3: Implement `recordDeploy`**

In `~/Desktop/fin-integrity-node/src/client.ts`, add a private helper and the public method inside the `FinIntegrityClient` class (place `recordDeploy` next to the public `processor`/`ledger` API, and `cleanReleaseLabel` near the bottom of the file as a module function):

```ts
// module-scope helper (bottom of file, next to other helpers)
function cleanReleaseLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim();
  if (!v || v.length > 200 || /[\n\t]/.test(v)) return undefined;
  return v;
}
```

```ts
// public method on the class
/** Record a deploy marker so reconciliation can attribute a discrepancy spike
 *  to the release that caused it. Infrequent; sent directly (not batched).
 *  Fail-open — never throws into your deploy pipeline. */
async recordDeploy(
  release: string,
  opts: { environment?: string; deployedAt?: string | Date } = {},
): Promise<void> {
  try {
    const clean = cleanReleaseLabel(release);
    if (!clean) return;
    const body: Record<string, unknown> = { release: clean, source: "sdk" };
    if (opts.environment != null) body.environment = opts.environment;
    if (opts.deployedAt != null) {
      body.deployed_at = opts.deployedAt instanceof Date ? opts.deployedAt.toISOString() : String(opts.deployedAt);
    }
    const res = await fetch(this.endpoint.replace(/\/+$/, "") + "/v1/deploys", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`fin-integrity: recordDeploy got ${res.status}`);
  } catch (err) {
    this.onError(err);  // fail-open
  }
}
```

(`this.endpoint`, `this.apiKey`, `this.onError` already exist on the class.)

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/Desktop/fin-integrity-node && npx vitest run test/deploy.test.ts && npm run typecheck`
Expected: 3 passing tests; typecheck clean.

- [ ] **Step 5: Commit**

```bash
cd ~/Desktop/fin-integrity-node
git add src/client.ts test/deploy.test.ts
git commit -m "feat: recordDeploy() sends a deploy marker for suspect-deploy attribution"
```

---

### Task 4: Reconcile — pure `findSuspects` detection

**Files:**
- Create: `services/reconcile/src/suspect.ts`
- Test: `services/reconcile/src/suspect.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Deploy { id: string; deployed_at: string; }
  export interface SuspectIncident { incident_type: string; occurred_at: string; amount_minor: string | null; currency: string | null; }
  export interface SuspectFinding {
    deploy_id: string; incident_type: string;
    before_rate: number; after_rate: number; incident_count: number;
    impact: { currency: string; minor: string }[];
  }
  export function findSuspects(
    deploys: Deploy[],
    incidents: SuspectIncident[],
    events: { occurred_at: string }[],
    now: Date,
    opts?: Partial<Thresholds>,
  ): SuspectFinding[];
  ```

- [ ] **Step 1: Write the failing test**

Create `services/reconcile/src/suspect.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { findSuspects } from "./suspect";

const iso = (daysFromNow: number) => new Date(Date.UTC(2026, 0, 10) + daysFromNow * 86400000).toISOString();
const NOW = new Date(Date.UTC(2026, 0, 10) + 3 * 86400000); // deploy at day 0, now at day 3

// 40 events/day of steady volume across before+after windows.
function events(): { occurred_at: string }[] {
  const out: { occurred_at: string }[] = [];
  for (let d = -3; d < 3; d++) for (let i = 0; i < 40; i++) out.push({ occurred_at: iso(d + i / 40) });
  return out;
}
const deploys = [{ id: "dep_1", deployed_at: iso(0) }];

function incidents(beforeN: number, afterN: number): any[] {
  const out: any[] = [];
  for (let i = 0; i < beforeN; i++) out.push({ incident_type: "payment_missing_ledger", occurred_at: iso(-1 - i / 100), amount_minor: "1000", currency: "usd" });
  for (let i = 0; i < afterN; i++) out.push({ incident_type: "payment_missing_ledger", occurred_at: iso(1 + i / 100), amount_minor: "1000", currency: "usd" });
  return out;
}

describe("findSuspects", () => {
  it("flags a genuine rate jump and sums impact per currency", () => {
    const found = findSuspects(deploys, incidents(1, 20), events(), NOW);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ deploy_id: "dep_1", incident_type: "payment_missing_ledger", incident_count: 20 });
    expect(found[0]!.after_rate).toBeGreaterThan(found[0]!.before_rate * 3);
    expect(found[0]!.impact).toEqual([{ currency: "usd", minor: "20000" }]);
  });

  it("does not flag a stable rate", () => {
    expect(findSuspects(deploys, incidents(18, 20), events(), NOW)).toHaveLength(0);
  });

  it("does not flag below the volume guard", () => {
    const few = [{ occurred_at: iso(-1) }, { occurred_at: iso(1) }];
    expect(findSuspects(deploys, incidents(0, 8), few, NOW)).toHaveLength(0);
  });

  it("flags when the type was absent before the deploy", () => {
    const found = findSuspects(deploys, incidents(0, 10), events(), NOW);
    expect(found).toHaveLength(1);
    expect(found[0]!.before_rate).toBe(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run services/reconcile/src/suspect.test.ts`
Expected: FAIL — cannot find module `./suspect`.

- [ ] **Step 3: Implement `findSuspects`**

Create `services/reconcile/src/suspect.ts`:

```ts
// Deploy-anchored suspect detection: for each deploy marker, compare each
// incident type's rate (incidents/event) in the window after vs before it. A
// material jump past the guards is a suspect finding. Pure + unit-tested; the
// DB wiring lives in handler.ts.

export interface Deploy {
  id: string;
  deployed_at: string;
}
export interface SuspectIncident {
  incident_type: string;
  occurred_at: string;
  amount_minor: string | null;
  currency: string | null;
}
export interface SuspectFinding {
  deploy_id: string;
  incident_type: string;
  before_rate: number;
  after_rate: number;
  incident_count: number;
  impact: { currency: string; minor: string }[];
}
export interface Thresholds {
  factor: number;
  floor: number;
  minAfterCount: number;
  minEvents: number;
  lookbackDays: number;
  maxWindowDays: number;
}
export const DEFAULTS: Thresholds = {
  factor: 3,
  floor: 0.01,
  minAfterCount: 5,
  minEvents: 20,
  lookbackDays: 7,
  maxWindowDays: 14,
};

const DAY = 86_400_000;
const ms = (iso: string) => Date.parse(iso);

export function findSuspects(
  deploys: Deploy[],
  incidents: SuspectIncident[],
  events: { occurred_at: string }[],
  now: Date,
  opts: Partial<Thresholds> = {},
): SuspectFinding[] {
  const t = { ...DEFAULTS, ...opts };
  const nowMs = now.getTime();
  const sorted = [...deploys].sort((a, b) => ms(a.deployed_at) - ms(b.deployed_at));
  const evTimes = events.map((e) => ms(e.occurred_at)).sort((a, b) => a - b);
  const countIn = (arr: number[], lo: number, hi: number) => arr.filter((x) => x >= lo && x < hi).length;

  const findings: SuspectFinding[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const d = sorted[i]!;
    const dAt = ms(d.deployed_at);
    if (dAt < nowMs - t.lookbackDays * DAY) continue; // only recent deploys

    const nextAt = i + 1 < sorted.length ? ms(sorted[i + 1]!.deployed_at) : nowMs;
    const afterEnd = Math.min(nextAt, dAt + t.maxWindowDays * DAY, nowMs);
    const afterLen = afterEnd - dAt;
    if (afterLen <= 0) continue;
    const beforeStart = dAt - afterLen;

    const eventsAfter = countIn(evTimes, dAt, afterEnd);
    const eventsBefore = countIn(evTimes, beforeStart, dAt);
    if (eventsAfter < t.minEvents || eventsBefore < t.minEvents) continue;

    // group incidents by type within each window
    const types = new Set(incidents.map((x) => x.incident_type));
    for (const type of types) {
      const ofType = incidents.filter((x) => x.incident_type === type);
      const after = ofType.filter((x) => { const m = ms(x.occurred_at); return m >= dAt && m < afterEnd; });
      const beforeCount = ofType.filter((x) => { const m = ms(x.occurred_at); return m >= beforeStart && m < dAt; }).length;

      const afterRate = after.length / eventsAfter;
      const beforeRate = beforeCount / eventsBefore;
      const jumped = beforeRate === 0 ? true : afterRate >= t.factor * beforeRate;
      if (!(after.length >= t.minAfterCount && afterRate >= t.floor && jumped)) continue;

      const byCurrency = new Map<string, bigint>();
      for (const inc of after) {
        if (inc.amount_minor == null) continue;
        const cur = inc.currency ?? "usd";
        byCurrency.set(cur, (byCurrency.get(cur) ?? 0n) + BigInt(inc.amount_minor));
      }
      findings.push({
        deploy_id: d.id,
        incident_type: type,
        before_rate: beforeRate,
        after_rate: afterRate,
        incident_count: after.length,
        impact: [...byCurrency.entries()].map(([currency, minor]) => ({ currency, minor: minor.toString() })),
      });
    }
  }
  return findings;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run services/reconcile/src/suspect.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add services/reconcile/src/suspect.ts services/reconcile/src/suspect.test.ts
git commit -m "feat(reconcile): pure findSuspects deploy-anchored detection"
```

---

### Task 5: Reconcile — DB wiring, persistence & notification

**Files:**
- Modify: `services/reconcile/src/suspect.ts` (add `detectSuspectDeploys`)
- Modify: `services/reconcile/src/handler.ts` (call it in the sweep)
- Test: `services/reconcile/src/suspect.test.ts` (add a mock-db wiring test)

**Interfaces:**
- Consumes: `findSuspects(...)` (Task 4); a Supabase-like `db` with `.from(table).select/insert/upsert/eq/gte/order` and `sendMail` from `@fin/shared`.
- Produces: `export async function detectSuspectDeploys(db, workspaceId, environment, now): Promise<void>` — loads recent deploys/incidents/events, upserts findings, and emails newly-detected suspects to the workspace's incident recipients (sets `notified_at`).

- [ ] **Step 1: Write the failing test**

Add to `services/reconcile/src/suspect.test.ts`:

```ts
import { detectSuspectDeploys } from "./suspect";

// Minimal Supabase-shaped fake: each from(table) returns a thenable builder
// whose terminal result is looked up by table+op; captures upsert/update args.
function fakeDb(data: Record<string, any[]>, captured: Record<string, any[]>) {
  const builder = (table: string) => {
    let op = "select";
    const b: any = {
      _rows: data[table] ?? [],
      select() { return b; }, eq() { return b; }, gte() { return b; }, order() { return b; },
      not() { return b; }, in() { return b; }, is() { return b; },
      insert(v: any) { op = "insert"; (captured[`${table}.insert`] ??= []).push(v); return b; },
      upsert(v: any) { op = "upsert"; (captured[`${table}.upsert`] ??= []).push(v); return b; },
      update(v: any) { op = "update"; (captured[`${table}.update`] ??= []).push(v); return b; },
      single() { return Promise.resolve({ data: b._rows[0] ?? null, error: null }); },
      then(res: any) { return Promise.resolve({ data: op === "select" ? b._rows : null, error: null }).then(res); },
    };
    return b;
  };
  return {
    from: builder,
    auth: { admin: { getUserById: async () => ({ data: { user: { email: "ops@example.com" } } }) } },
  };
}

describe("detectSuspectDeploys", () => {
  it("upserts a finding and marks it notified", async () => {
    const captured: Record<string, any[]> = {};
    // one deploy at day 0; a spike of 20 incidents after, 1 before; steady events
    const iso2 = (d: number) => new Date(Date.UTC(2026, 0, 10) + d * 86400000).toISOString();
    const evs: any[] = [];
    for (let d = -3; d < 3; d++) for (let i = 0; i < 40; i++) evs.push({ occurred_at: iso2(d + i / 40) });
    // Shaped exactly as detectSuspectDeploys reads it: incident_type (aliased
    // from `type`) + an embedded financial_events row.
    const inc = (d: number) => ({
      incident_type: "payment_missing_ledger",
      financial_events: { occurred_at: iso2(d), amount_minor: "1000", currency: "usd" },
    });
    const incs: any[] = [inc(-1)];
    for (let i = 0; i < 20; i++) incs.push(inc(1 + i / 100));
    const db = fakeDb({
      deploys: [{ id: "dep_1", deployed_at: iso2(0) }],
      incidents: incs,           // table name must match the query in Step 3
      financial_events: evs,
      notification_prefs: [],    // empty → no email attempted in a unit test
      suspect_deploys: [],       // nothing recorded yet → this is a NEW finding
    } as any, captured);

    await detectSuspectDeploys(db as any, "ws_1", "production", new Date(Date.UTC(2026, 0, 13)));

    const upserted = captured["suspect_deploys.upsert"]?.[0];
    expect(upserted).toMatchObject({
      workspace_id: "ws_1", environment: "production", deploy_id: "dep_1",
      incident_type: "payment_missing_ledger", incident_count: 20,
    });
    // isNew path also stamps notified_at
    expect(upserted.notified_at).toBeTruthy();
  });
});
```

Note: this test pins the wiring contract (a finding is upserted with the right shape). It intentionally uses simple fakes; the detection math is already covered by Task 4.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run services/reconcile/src/suspect.test.ts -t detectSuspectDeploys`
Expected: FAIL — `detectSuspectDeploys is not a function`.

- [ ] **Step 3: Implement `detectSuspectDeploys`**

Append to `services/reconcile/src/suspect.ts` (import `sendMail`, `log`, `toFinError` from `@fin/shared` at the top of the file):

```ts
import { sendMail, log, toFinError } from "@fin/shared";

/** Load recent data for one (workspace, environment), detect suspect deploys,
 *  persist them, and email newly-detected ones. Best-effort — a failure here
 *  never fails the reconcile run. */
export async function detectSuspectDeploys(
  db: any,
  workspaceId: string,
  environment: string,
  now: Date,
): Promise<void> {
  try {
    const since = new Date(now.getTime() - (DEFAULTS.lookbackDays + DEFAULTS.maxWindowDays + 1) * DAY).toISOString();

    const [depRes, incRes, evRes] = await Promise.all([
      db.from("deploys").select("id,deployed_at").eq("workspace_id", workspaceId).eq("environment", environment)
        .gte("deployed_at", new Date(now.getTime() - DEFAULTS.lookbackDays * DAY).toISOString())
        .order("deployed_at", { ascending: true }),
      // incidents joined to their event's occurred_at + amount
      db.from("incidents")
        .select("incident_type:type,financial_events(occurred_at,amount_minor,currency)")
        .eq("workspace_id", workspaceId).eq("environment", environment)
        .gte("created_at", since),
      db.from("financial_events").select("occurred_at")
        .eq("workspace_id", workspaceId).eq("environment", environment)
        .gte("occurred_at", since),
    ]);
    const deploys = (depRes.data ?? []) as { id: string; deployed_at: string }[];
    if (deploys.length === 0) return;

    const incidents = ((incRes.data ?? []) as any[])
      .map((r) => ({
        incident_type: r.incident_type as string,
        occurred_at: r.financial_events?.occurred_at as string | undefined,
        amount_minor: (r.financial_events?.amount_minor ?? null) as string | null,
        currency: (r.financial_events?.currency ?? null) as string | null,
      }))
      .filter((r) => typeof r.occurred_at === "string") as {
        incident_type: string; occurred_at: string; amount_minor: string | null; currency: string | null;
      }[];
    const events = (evRes.data ?? []) as { occurred_at: string }[];

    const findings = findSuspects(deploys, incidents, events, now);
    if (findings.length === 0) return;

    // Which (deploy,type) are already recorded? (so we notify only new ones)
    const existing = await db.from("suspect_deploys")
      .select("deploy_id,incident_type,notified_at")
      .eq("workspace_id", workspaceId).eq("environment", environment);
    const seen = new Map<string, { notified_at: string | null }>(
      ((existing.data ?? []) as any[]).map((r) => [`${r.deploy_id}|${r.incident_type}`, r]),
    );

    for (const f of findings) {
      const key = `${f.deploy_id}|${f.incident_type}`;
      const already = seen.get(key);
      const isNew = !already;
      await db.from("suspect_deploys").upsert(
        {
          workspace_id: workspaceId,
          environment,
          deploy_id: f.deploy_id,
          incident_type: f.incident_type,
          before_rate: f.before_rate,
          after_rate: f.after_rate,
          incident_count: f.incident_count,
          impact: f.impact,
          ...(isNew ? { notified_at: new Date().toISOString() } : {}),
        },
        { onConflict: "workspace_id,deploy_id,incident_type" },
      );
      if (isNew) await notifySuspect(db, workspaceId, environment, f);
    }
  } catch (err) {
    log.warn("suspect-deploy detection failed (run unaffected)", { err: toFinError(err), workspace_id: workspaceId });
  }
}

async function notifySuspect(db: any, workspaceId: string, environment: string, f: SuspectFinding): Promise<void> {
  const prefs = await db.from("notification_prefs").select("user_id")
    .eq("workspace_id", workspaceId).eq("incident_email", true);
  const subs = (prefs.data ?? []) as { user_id: string }[];
  if (subs.length === 0) return;
  const dollars = f.impact.map((i) => `${i.currency.toUpperCase()} ${(Number(i.minor) / 100).toFixed(2)}`).join(", ") || "—";
  const html =
    `<p>🚀 <strong>Suspect deploy</strong> in <strong>${environment}</strong>.</p>` +
    `<p><code>${f.incident_type.replace(/_/g, " ")}</code> jumped ` +
    `${(f.before_rate * 100).toFixed(1)}% → ${(f.after_rate * 100).toFixed(1)}% ` +
    `(${f.incident_count} incidents, ${dollars}).</p>`;
  for (const s of subs) {
    const u = await db.auth.admin.getUserById(s.user_id);
    const to = u.data.user?.email;
    if (to) await sendMail({ to, subject: `Suspect deploy — ${f.incident_type} (${environment})`, html });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run services/reconcile/src/suspect.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Wire into the sweep**

In `services/reconcile/src/handler.ts`, import at top: `import { detectSuspectDeploys } from "./suspect.js";`. In `runSweep`, immediately after the `const r = await handler({ workspaceId: w.id, environment, ... });` call (inside the per-environment loop, after the incidents are opened), add:

```ts
        await detectSuspectDeploys(db, w.id, environment, new Date());
```

(`db` and `w.id`/`environment` are in scope in that loop; `detectSuspectDeploys` is best-effort so it won't break the sweep.)

- [ ] **Step 6: Typecheck, run all reconcile tests, commit**

Run: `pnpm --filter @fin/reconcile typecheck && npx vitest run services/reconcile/src/`
Expected: typecheck clean; `engine.test.ts` + `suspect.test.ts` all pass.

```bash
git add services/reconcile/src/suspect.ts services/reconcile/src/suspect.test.ts services/reconcile/src/handler.ts
git commit -m "feat(reconcile): detect + persist + notify suspect deploys in the sweep"
```

---

### Task 6: Web — Releases page, nav, record-a-deploy

**Files:**
- Modify: `apps/web/app/(dashboard)/_components/Sidebar.tsx` (nav item)
- Create: `apps/web/app/(dashboard)/releases/page.tsx`
- Create: `apps/web/app/(dashboard)/releases/actions.ts`
- Create: `apps/web/app/(dashboard)/_components/RecordDeploy.tsx`

**Interfaces:**
- Consumes: `getActiveWorkspace`, `getActiveEnvironment`, `getMyRole`, `canManageKeys` from `@/lib/workspace`; `serviceClient` from `@/lib/supabase/service`; `createClient` from `@/lib/supabase/server`; `SubmitButton` from `@/app/_components/SubmitButton`.
- Produces: server actions `recordDeploy(formData)` and `dismissSuspect(formData)`; a `/releases` route.

- [ ] **Step 1: Add the nav item**

In `apps/web/app/(dashboard)/_components/Sidebar.tsx`, add to the `NAV` array after the Ledger entry:

```ts
  { href: "/releases", label: "Releases", icon: "releases" },
```

And add a `releases` case to the `Icon` component's `p` map (a small rocket/tag glyph):

```tsx
    releases: <><path d="M4 13l6-6 5 5-6 6H4v-5z" /><circle cx="14" cy="8" r="1.5" /></>,
```

- [ ] **Step 2: Write the server actions**

Create `apps/web/app/(dashboard)/releases/actions.ts`:

```ts
"use server";

import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getActiveEnvironment, getMyRole, canManageKeys } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";

export async function recordDeploy(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  if (!canManageKeys(await getMyRole(ws.id))) {
    redirect(`/releases?error=${encodeURIComponent("You don't have permission to record a deploy.")}`);
  }
  const release = String(formData.get("release") ?? "").trim();
  if (!release || release.length > 200) {
    redirect(`/releases?error=${encodeURIComponent("Enter a release label (e.g. v2.3.0 or a git SHA).")}`);
  }
  const environment = await getActiveEnvironment(ws.id);
  await serviceClient().from("deploys").insert({
    workspace_id: ws.id, environment, release, source: "dashboard", created_by: user.id,
  });
  redirect(`/releases?recorded=${Date.now()}`);
}

export async function dismissSuspect(formData: FormData) {
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  if (!canManageKeys(await getMyRole(ws.id))) redirect("/releases");
  const id = String(formData.get("id") ?? "");
  if (id) {
    await serviceClient().from("suspect_deploys").update({ status: "dismissed" }).eq("id", id).eq("workspace_id", ws.id);
  }
  redirect("/releases");
}
```

- [ ] **Step 3: Write the RecordDeploy modal component**

Create `apps/web/app/(dashboard)/_components/RecordDeploy.tsx` (mirrors `CreateKey.tsx`):

```tsx
"use client";

import { useState, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { recordDeploy } from "../releases/actions";
import SubmitButton from "@/app/_components/SubmitButton";

export default function RecordDeploy({ environment }: { environment: string }) {
  const [open, setOpen] = useState(false);
  const recorded = useSearchParams().get("recorded");

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => { if (recorded) setOpen(false); }, [recorded]);

  return (
    <>
      <div className="head-actions">
        <button type="button" className="btn-primary" onClick={() => setOpen(true)}>Record a deploy</button>
      </div>
      {open && (
        <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div className="modal" role="dialog" aria-modal="true" aria-label="Record a deploy">
            <h3>Record a deploy</h3>
            <p className="muted small">
              Marks a release deployed to <strong>{environment}</strong> now. Reconciliation attributes any
              discrepancy spike after it to this release.
            </p>
            <form action={recordDeploy} className="modal-form">
              <label>Release<input className="modal-input" name="release" placeholder="v2.3.0 or a git SHA" autoFocus required /></label>
              <div className="modal-actions">
                <button type="button" className="btn-cancel" onClick={() => setOpen(false)}>Cancel</button>
                <SubmitButton pendingText="Recording…">Record deploy</SubmitButton>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
```

- [ ] **Step 4: Write the Releases page (release list + health)**

Create `apps/web/app/(dashboard)/releases/page.tsx`:

```tsx
import { getActiveWorkspace, getActiveEnvironment, getMyRole, canManageKeys } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { fmtDate } from "@/lib/format";
import RecordDeploy from "../_components/RecordDeploy";

export const dynamic = "force-dynamic";

interface DeployRow { id: string; release: string; deployed_at: string; source: string; }

export default async function ReleasesPage({ searchParams }: { searchParams: { error?: string; recorded?: string } }) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const environment = await getActiveEnvironment(ws.id);
  const canManage = canManageKeys(await getMyRole(ws.id));
  const supabase = createClient();

  const { data: deployData } = await supabase
    .from("deploys").select("id,release,deployed_at,source")
    .eq("workspace_id", ws.id).eq("environment", environment)
    .order("deployed_at", { ascending: false }).limit(50);
  const deploys = (deployData ?? []) as DeployRow[];

  // window health per deploy: [deployed_at, next deploy or now)
  const health = await Promise.all(deploys.map(async (d, i) => {
    const start = d.deployed_at;
    const end = i === 0 ? new Date().toISOString() : deploys[i - 1]!.deployed_at;
    const [{ count: total }, { count: reconciled }, { count: incidents }] = await Promise.all([
      supabase.from("financial_events").select("id", { count: "exact", head: true })
        .eq("workspace_id", ws.id).eq("environment", environment).gte("occurred_at", start).lt("occurred_at", end),
      supabase.from("financial_events").select("id", { count: "exact", head: true })
        .eq("workspace_id", ws.id).eq("environment", environment).gte("occurred_at", start).lt("occurred_at", end)
        .not("reconciled_at", "is", null),
      supabase.from("incidents").select("id", { count: "exact", head: true })
        .eq("workspace_id", ws.id).eq("environment", environment).gte("created_at", start).lt("created_at", end),
    ]);
    const t = total ?? 0, r = reconciled ?? 0;
    return { total: t, matchRate: t ? Math.round((r / t) * 100) : null, incidents: incidents ?? 0 };
  }));

  return (
    <>
      <div className="page-head">
        <div><h1>Releases</h1><div className="sub">Deploys in {environment} and their reconciliation health</div></div>
        {canManage && <RecordDeploy environment={environment} />}
      </div>
      {searchParams.recorded && <div className="reveal-box"><div className="reveal-title">Deploy recorded in {environment}.</div></div>}
      {searchParams.error && <p className="error">{searchParams.error}</p>}
      <div className="table-wrap">
        {deploys.length === 0 ? (
          <p className="empty">No deploys recorded yet. Record one, or call <code>fi.recordDeploy(&quot;v2.3.0&quot;)</code> from your pipeline.</p>
        ) : (
          <table>
            <thead><tr><th>Release</th><th>Deployed</th><th>Source</th><th>Events</th><th>Match rate</th><th>Incidents</th></tr></thead>
            <tbody>
              {deploys.map((d, i) => (
                <tr key={d.id}>
                  <td><span className="idcode">{d.release}</span></td>
                  <td className="muted mono small">{fmtDate(d.deployed_at)}</td>
                  <td><span className="chip">{d.source}</span></td>
                  <td>{health[i]!.total}</td>
                  <td>{health[i]!.matchRate == null ? "—" : `${health[i]!.matchRate}%`}</td>
                  <td>{health[i]!.incidents}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
```

- [ ] **Step 5: Typecheck, build, commit**

Run: `pnpm --filter @fin/web typecheck && pnpm --filter @fin/web build 2>&1 | grep -E "error|/releases|✓ Compiled"`
Expected: typecheck clean; build shows `✓ Compiled successfully` and a `/releases` route.

```bash
git add "apps/web/app/(dashboard)/_components/Sidebar.tsx" "apps/web/app/(dashboard)/releases" "apps/web/app/(dashboard)/_components/RecordDeploy.tsx"
git commit -m "feat(web): Releases page with per-release health + record-a-deploy"
```

---

### Task 7: Web — suspect callouts + Overview banner

**Files:**
- Create: `apps/web/app/(dashboard)/_components/SuspectCallouts.tsx`
- Modify: `apps/web/app/(dashboard)/releases/page.tsx` (render callouts)
- Modify: `apps/web/app/(dashboard)/page.tsx` (Overview banner)
- Modify: `apps/web/app/globals.css` (callout styles)

**Interfaces:**
- Consumes: `serviceClient` (open suspects bypass the per-user path cleanly, and match the admin read style); `dismissSuspect` from `../releases/actions`.
- Produces: `SuspectCallouts` server component; a shared `getOpenSuspects(workspaceId, environment)` helper.

- [ ] **Step 1: Write the shared query + callout component**

Create `apps/web/app/(dashboard)/_components/SuspectCallouts.tsx`:

```tsx
import { serviceClient } from "@/lib/supabase/service";
import { dismissSuspect } from "../releases/actions";
import SubmitButton from "@/app/_components/SubmitButton";

interface Suspect {
  id: string; incident_type: string; before_rate: number; after_rate: number;
  incident_count: number; impact: { currency: string; minor: string }[]; detected_at: string;
  deploys: { release: string } | null;
}

export async function getOpenSuspects(workspaceId: string, environment: string): Promise<Suspect[]> {
  const svc = serviceClient();
  const { data } = await svc
    .from("suspect_deploys")
    .select("id,incident_type,before_rate,after_rate,incident_count,impact,detected_at,deploys(release)")
    .eq("workspace_id", workspaceId).eq("environment", environment).eq("status", "open")
    .order("detected_at", { ascending: false });
  return (data ?? []) as unknown as Suspect[];
}

function money(impact: { currency: string; minor: string }[]): string {
  if (!impact.length) return "—";
  return impact.map((i) => `${i.currency.toUpperCase()} ${(Number(i.minor) / 100).toFixed(2)}`).join(", ");
}

export default function SuspectCallouts({ suspects, canManage }: { suspects: Suspect[]; canManage: boolean }) {
  if (suspects.length === 0) return null;
  return (
    <div className="suspect-list">
      {suspects.map((s) => (
        <div className="suspect-card" key={s.id}>
          <div className="suspect-body">
            <div className="suspect-title">🚀 Suspect deploy: <span className="idcode">{s.deploys?.release ?? "unknown"}</span></div>
            <div className="small">
              <b>{s.incident_type.replace(/_/g, " ")}</b> jumped {(s.before_rate * 100).toFixed(1)}% → {(s.after_rate * 100).toFixed(1)}%
              {" "}— {s.incident_count} incident{s.incident_count === 1 ? "" : "s"}, <b>{money(s.impact)}</b>
            </div>
          </div>
          {canManage && (
            <form action={dismissSuspect}>
              <input type="hidden" name="id" value={s.id} />
              <SubmitButton className="btn-cancel" pendingText="…">Dismiss</SubmitButton>
            </form>
          )}
        </div>
      ))}
    </div>
  );
}
```

- [ ] **Step 2: Add callout styles**

Append to `apps/web/app/globals.css`:

```css
/* ===== Suspect deploy callouts ===== */
.suspect-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 20px; }
.suspect-card { display: flex; align-items: center; justify-content: space-between; gap: 16px; background: var(--danger-bg); border: 1px solid var(--crit); border-radius: 12px; padding: 14px 18px; }
.suspect-title { font-weight: 600; margin-bottom: 3px; }
.suspect-body { min-width: 0; }
```

(`--danger-bg` and `--crit` already exist as tokens.)

- [ ] **Step 3: Render callouts on the Releases page**

In `apps/web/app/(dashboard)/releases/page.tsx`, add imports and render the callouts above the table. Add:

```tsx
import SuspectCallouts, { getOpenSuspects } from "../_components/SuspectCallouts";
```

After computing `canManage`, add: `const suspects = await getOpenSuspects(ws.id, environment);` and render `<SuspectCallouts suspects={suspects} canManage={canManage} />` immediately after the `{searchParams.error && …}` line.

- [ ] **Step 4: Add the Overview banner**

In `apps/web/app/(dashboard)/page.tsx`, import `getOpenSuspects` and `SuspectCallouts`:

```tsx
import SuspectCallouts, { getOpenSuspects } from "./_components/SuspectCallouts";
import { getMyRole, canManageKeys } from "@/lib/workspace";
```

After `const environment = await getActiveEnvironment(ws.id);`, add:

```tsx
  const suspects = await getOpenSuspects(ws.id, environment);
  const canManage = canManageKeys(await getMyRole(ws.id));
```

Render `<SuspectCallouts suspects={suspects} canManage={canManage} />` immediately after the opening `<>` and before the first `<div className="page-head">`.

- [ ] **Step 5: Typecheck, build, commit**

Run: `pnpm --filter @fin/web typecheck && pnpm --filter @fin/web build 2>&1 | grep -E "error|✓ Compiled"`
Expected: typecheck clean; `✓ Compiled successfully`.

```bash
git add "apps/web/app/(dashboard)/_components/SuspectCallouts.tsx" "apps/web/app/(dashboard)/releases/page.tsx" "apps/web/app/(dashboard)/page.tsx" apps/web/app/globals.css
git commit -m "feat(web): suspect-deploy callouts on Releases + Overview banner"
```

---

### Task 8: End-to-end verification (manual)

**Files:** none (verification only)

- [ ] **Step 1: Bring up local infra**

Run: `supabase db reset && docker compose up -d minio elasticmq`
Expected: migrations through `0022` applied.

- [ ] **Step 2: Seed a deploy + a post-deploy spike, run reconcile**

Insert (via psql) a workspace, a `deploys` row 2 days ago, ~40 `financial_events` before and after with matching `ledger_entries` except a spike of ~20 unmatched `payment` events after the deploy (so reconcile opens `payment_missing_ledger` incidents), then run `pnpm --filter @fin/reconcile once <workspaceId> production`.
Expected: the run opens ~20 incidents; a `suspect_deploys` row appears:
```bash
PGPASSWORD=postgres psql -h 127.0.0.1 -p 54322 -U postgres -d postgres -c "select release, incident_type, before_rate, after_rate, incident_count, impact from suspect_deploys sd join deploys d on d.id=sd.deploy_id;"
```
Expected: one row, `incident_type=payment_missing_ledger`, `after_rate` ≫ `before_rate`, `incident_count≈20`, `impact` a usd sum.

- [ ] **Step 3: Verify the UI**

Run the web app (`pnpm --filter @fin/web dev`), sign in, open `/releases` in the `production` env.
Expected: the deploy is listed with health; a suspect callout shows the release, the jump, count, and $; Dismiss hides it; the Overview page shows the banner.

- [ ] **Step 4: Verify the ingest + SDK path**

Run: `curl -s -X POST http://127.0.0.1:3005/v1/deploys -H "authorization: Bearer <secret key>" -H "content-type: application/json" -d '{"release":"v9.9.9","environment":"production"}'`
Expected: `{"id":"…"}`; the marker appears on `/releases`.

- [ ] **Step 5: Full test sweep**

Run: `pnpm -r typecheck && npx vitest run services/ingest services/reconcile && (cd ~/Desktop/fin-integrity-node && npx vitest run)`
Expected: all green.

---

## Notes for the implementer

- The reconcile incident→event join in Task 5 relies on `incidents.financial_event_id` (a FK to `financial_events`). PostgREST expresses this as the embedded `financial_events(...)` selector shown. If an incident type has no event (rare), it's dropped from rate math — acceptable.
- Do NOT add a per-event `release` column; the deploy-marker timeline is the entire signal by design.
- `impact` sums use `BigInt` — never coerce minor-unit strings through `Number` for the stored value (display-only `Number(...)/100` in the UI is fine).
- Deploy + dismiss are `canManageKeys` (owner/admin); viewing is any member via RLS.
- Follow-ups (out of scope): Python/adapter `recordDeploy`, GitHub auto-ingest, a dedicated suspect-deploy notification toggle, per-incident "deployed during vX" context.
