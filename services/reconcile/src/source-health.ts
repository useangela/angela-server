// Adaptive silent-source detection. Pure assessor: given each source's recent
// receipt timestamps (created_at) plus its previously-learned cadence, decide
// healthy vs silent. No I/O — unit-tested. The DB wrapper (below, added in a
// later task) loads the data and persists/notifies.

import { sendMail, log, toFinError } from "@angela/shared";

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
        row.resolved_at = null;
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
      environment,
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
