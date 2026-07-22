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
