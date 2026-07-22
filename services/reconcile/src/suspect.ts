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
        const cur = inc.currency ?? "unknown";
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
