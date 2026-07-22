import { describe, it, expect } from "vitest";
import { findSuspects, detectSuspectDeploys } from "./suspect";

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

  it("skips when only the AFTER window meets minEvents", () => {
    // Construct events where BEFORE < 20 but AFTER >= 20
    const asymmetricEvents = [
      { occurred_at: iso(-1.5) },
      { occurred_at: iso(-1.4) },
      { occurred_at: iso(-1.3) },
      { occurred_at: iso(-1.2) },
      { occurred_at: iso(-1.1) },
      ...Array.from({ length: 22 }, (_, i) => ({ occurred_at: iso(0.1 + i * 0.1) })),
    ];
    const asymmetricIncidents = incidents(0, 15); // 0 before, 15 after (would flag if guard missing)
    const found = findSuspects(deploys, asymmetricIncidents, asymmetricEvents, NOW);
    expect(found).toHaveLength(0); // Should skip due to minEvents guard on BEFORE window
  });
});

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

  it("does not re-notify an already-recorded suspect", async () => {
    const captured: Record<string, any[]> = {};
    const iso2 = (d: number) => new Date(Date.UTC(2026, 0, 10) + d * 86400000).toISOString();
    const evs: any[] = [];
    for (let d = -3; d < 3; d++) for (let i = 0; i < 40; i++) evs.push({ occurred_at: iso2(d + i / 40) });
    const inc = (d: number) => ({
      incident_type: "payment_missing_ledger",
      financial_events: { occurred_at: iso2(d), amount_minor: "1000", currency: "usd" },
    });
    const incs: any[] = [inc(-1)];
    for (let i = 0; i < 20; i++) incs.push(inc(1 + i / 100));
    const db = fakeDb({
      deploys: [{ id: "dep_1", deployed_at: iso2(0) }],
      incidents: incs,
      financial_events: evs,
      notification_prefs: [],
      suspect_deploys: [{ deploy_id: "dep_1", incident_type: "payment_missing_ledger", notified_at: "2026-01-01T00:00:00Z" }],
    } as any, captured);

    await detectSuspectDeploys(db as any, "ws_1", "production", new Date(Date.UTC(2026, 0, 13)));

    const upserted = captured["suspect_deploys.upsert"]?.[0];
    expect(upserted).toMatchObject({ deploy_id: "dep_1", incident_type: "payment_missing_ledger" });
    // not-new path never re-stamps notified_at (and thus never re-notifies)
    expect("notified_at" in upserted).toBe(false);
  });
});
