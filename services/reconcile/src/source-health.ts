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
