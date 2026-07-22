import { describe, it, expect } from "vitest";
import { assessSources } from "./source-health";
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

  it("tolerates a normal daily quiet period but flags a long one (factor×cadence branch)", () => {
    // 10 days of 3 events/day (1min apart), days 24h apart. p90 gap ≈ 24h,
    // so the silence threshold is max(3×24h, 2h) = 72h.
    const daily = (lastAgoDays: number): string[] => {
      const out: string[] = [];
      for (let d = 0; d < 10; d++) for (let i = 0; i < 3; i++) {
        out.push(new Date(NOW.getTime() - ((d + lastAgoDays) * 24 * 60 + i) * 60000).toISOString());
      }
      return out;
    };
    // last event 24h ago → 24h < 72h → healthy (NOT the floor: 24h already > 2h).
    expect(assessSources([one({ timestamps: daily(1) })], NOW)[0]!.status).toBe("healthy");
    // last event 4 days ago → 96h > 72h → silent.
    expect(assessSources([one({ timestamps: daily(4) })], NOW)[0]!.status).toBe("silent");
  });
});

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
