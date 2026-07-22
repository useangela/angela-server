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
