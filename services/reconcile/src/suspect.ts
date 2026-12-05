// Deploy-anchored suspect detection: for each deploy marker, compare each
// incident type's rate (incidents/event) in the window after vs before it. A
// material jump past the guards is a suspect finding. Pure + unit-tested; the
// DB wiring lives in handler.ts.

import { sendMail, log, toFinError } from "@angela/shared";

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
  const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
  const html =
    `<p>🚀 <strong>Suspect deploy</strong> in <strong>${esc(environment)}</strong>.</p>` +
    `<p><code>${f.incident_type.replace(/_/g, " ")}</code> jumped ` +
    `${(f.before_rate * 100).toFixed(1)}% → ${(f.after_rate * 100).toFixed(1)}% ` +
    `(${f.incident_count} incidents, ${dollars}).</p>`;
  for (const s of subs) {
    const u = await db.auth.admin.getUserById(s.user_id);
    const to = u.data.user?.email;
    if (to) await sendMail({ to, subject: `Suspect deploy — ${f.incident_type} (${environment})`, html });
  }
}
