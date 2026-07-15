import { getEnv, getDb, sendMail } from "@fin/shared";
import type { FinancialEvent, LedgerEntry, Subscription } from "@fin/shared";
import { reconcile } from "./engine.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Email whoever opted in (Settings → Notifications) that a run opened incidents.
 * Best-effort: a failed send must never fail the reconciliation run.
 */
async function notifyNewIncidents(
  db: any,
  workspaceId: string,
  environment: string,
  created: number,
  samples: { type: string; subject_external_id: string }[],
): Promise<void> {
  try {
    const prefs = await db
      .from("notification_prefs")
      .select("user_id")
      .eq("workspace_id", workspaceId)
      .eq("incident_email", true);
    const subs = (prefs.data ?? []) as { user_id: string }[];
    if (subs.length === 0) return;

    const wsRow = await db.from("workspaces").select("name").eq("id", workspaceId).maybeSingle();
    const wsName = (wsRow.data?.name as string) ?? "your workspace";
    const list = samples
      .slice(0, 5)
      .map((s) => `<li>${s.type.replace(/_/g, " ")} — <code>${s.subject_external_id}</code></li>`)
      .join("");

    const html =
      `<p><strong>${created}</strong> new incident${created === 1 ? "" : "s"} in <strong>${wsName}</strong> (${environment}).</p>` +
      `<ul>${list}</ul>` +
      (created > 5 ? `<p>…and ${created - 5} more.</p>` : "");

    for (const s of subs) {
      const u = await db.auth.admin.getUserById(s.user_id);
      const to = u.data.user?.email;
      if (!to) continue;
      await sendMail({
        to,
        subject: `${created} new incident${created === 1 ? "" : "s"} — ${wsName} (${environment})`,
        html,
      });
    }
  } catch (err) {
    console.error("[reconcile] incident notification failed (run unaffected):", err);
  }
}

export interface ReconcileResult {
  runId: string;
  scannedEvents: number;
  scannedLedgers: number;
  created: number;
  reopened: number;
  resolved: number;
}

// Stable per-hour key so a double-fired cron tick can't open two runs.
function hourBucket(d: Date): string {
  return d.toISOString().slice(0, 13); // 2026-07-12T14
}

/**
 * Reconcile every active workspace × every one of its environments.
 *
 * This is what the cron must call. handler() alone defaults to a single
 * workspace and the "test" environment — so calling it bare would silently
 * leave production (and every other workspace) unreconciled forever.
 *
 * runs are unique per (workspace_id, trigger_key) and the default trigger key
 * carries the environment, so each pair gets its own run and a re-fired tick
 * still can't double-open one.
 */
export async function reconcileAll(triggerKey?: string): Promise<ReconcileResult[]> {
  const db = getDb();
  const wsRes = await db.from("workspaces").select("id,name,onboarding_status");
  if (wsRes.error) throw new Error(`load workspaces: ${wsRes.error.message}`);

  const results: ReconcileResult[] = [];
  for (const w of (wsRes.data ?? []) as { id: string; name: string; onboarding_status: string }[]) {
    if (w.onboarding_status !== "active") continue; // skip half-onboarded workspaces
    const envRes = await db.from("workspace_environments").select("slug").eq("workspace_id", w.id);
    const slugs = ((envRes.data ?? []) as { slug: string }[]).map((e) => e.slug);
    for (const environment of slugs.length > 0 ? slugs : ["test"]) {
      try {
        const r = await handler({
          workspaceId: w.id,
          environment,
          ...(triggerKey ? { triggerKey: `${triggerKey}:${environment}` } : {}),
        });
        if (r) results.push(r);
      } catch (err) {
        // One workspace/environment must never sink the rest of the sweep.
        console.error(`[reconcile] ${w.name} (${w.id}) / ${environment} failed:`, err);
      }
    }
  }
  return results;
}

export async function handler(
  trigger?: { triggerKey?: string; workspaceId?: string; environment?: string },
): Promise<ReconcileResult | null> {
  const env = getEnv();
  const db = getDb();
  const ws = trigger?.workspaceId ?? env.WORKSPACE_ID;
  // Reconciliation is scoped to one environment — test traffic must never match
  // against production. Each environment gets its own run per tick.
  const environment = trigger?.environment ?? "test";
  const now = new Date();
  const triggerKey = trigger?.triggerKey ?? `${hourBucket(now)}:${environment}`;
  const lookbackStart = new Date(now.getTime() - env.RECONCILE_LOOKBACK_MINUTES * 60_000);

  // Open the run (idempotent per trigger_key).
  const runIns = await db
    .from("reconciliation_runs")
    .insert({
      workspace_id: ws,
      status: "running",
      window_start: lookbackStart.toISOString(),
      window_end: now.toISOString(),
      trigger_key: triggerKey,
    })
    .select("id")
    .single();
  if (runIns.error) {
    if (runIns.error.code === "23505") {
      console.log(`[reconcile] run ${triggerKey} already exists — skipping`);
      return null;
    }
    throw new Error(`open run failed: ${runIns.error.message}`);
  }
  const runId = runIns.data.id as string;

  try {
    // Load candidate events (unreconciled OR recent) + all ledger rows.
    const evRes = await db
      .from("financial_events")
      .select("*")
      .eq("workspace_id", ws)
      .eq("environment", environment)
      .or(`reconciled_at.is.null,occurred_at.gte.${lookbackStart.toISOString()}`);
    if (evRes.error) throw new Error(`load events: ${evRes.error.message}`);
    const events = (evRes.data ?? []) as FinancialEvent[];

    const lgRes = await db
      .from("ledger_entries")
      .select("*")
      .eq("workspace_id", ws)
      .eq("environment", environment);
    if (lgRes.error) throw new Error(`load ledgers: ${lgRes.error.message}`);
    const ledgers = (lgRes.data ?? []) as LedgerEntry[];

    // Live subscriptions only — the missed-charge rule is about money that
    // should still be arriving.
    const subRes = await db
      .from("subscriptions")
      .select("*")
      .eq("workspace_id", ws)
      .eq("environment", environment)
      .in("status", ["active", "past_due"]);
    if (subRes.error) throw new Error(`load subscriptions: ${subRes.error.message}`);
    const subscriptions = (subRes.data ?? []) as Subscription[];

    const result = reconcile(events, ledgers, {
      workspaceId: ws,
      now,
      gracePeriodHours: env.RECONCILE_GRACE_PERIOD_HOURS,
      amountPolicy: {
        toleranceBps: env.RECONCILE_AMOUNT_TOLERANCE_BPS,
        toleranceMinMinor: env.RECONCILE_AMOUNT_TOLERANCE_MIN_MINOR,
        feeNet: env.RECONCILE_FEE_NET,
      },
      subscriptions,
    });

    // Existing incidents drive insert-vs-update-vs-skip decisions.
    const exRes = await db
      .from("incidents")
      .select("id,dedupe_key,status")
      .eq("workspace_id", ws)
      .eq("environment", environment);
    if (exRes.error) throw new Error(`load incidents: ${exRes.error.message}`);
    const existing = new Map<string, { id: string; status: string }>();
    for (const row of (exRes.data ?? []) as { id: string; dedupe_key: string; status: string }[]) {
      existing.set(row.dedupe_key, { id: row.id, status: row.status });
    }

    const seenKeys = new Set(result.incidents.map((i) => i.dedupe_key));
    let created = 0;
    let reopened = 0;
    let resolved = 0;

    const toInsert: Record<string, unknown>[] = [];
    for (const inc of result.incidents) {
      const ex = existing.get(inc.dedupe_key);
      if (!ex) {
        toInsert.push({
          workspace_id: ws,
          environment,
          type: inc.type,
          severity: inc.severity,
          status: "open",
          financial_event_id: inc.financial_event_id,
          ledger_entry_id: inc.ledger_entry_id,
          subject_external_id: inc.subject_external_id,
          evidence: inc.evidence,
          dedupe_key: inc.dedupe_key,
          first_run_id: runId,
          last_seen_run_id: runId,
        });
        created++;
      } else if (ex.status === "ignored") {
        continue; // respect a human mute
      } else {
        const patch: Record<string, unknown> = {
          severity: inc.severity,
          evidence: inc.evidence,
          last_seen_run_id: runId,
          financial_event_id: inc.financial_event_id,
          ledger_entry_id: inc.ledger_entry_id,
        };
        if (ex.status === "resolved") {
          patch.status = "reopened";
          patch.resolved_at = null;
          reopened++;
        }
        const upd = await db.from("incidents").update(patch).eq("id", ex.id);
        if (upd.error) throw new Error(`update incident: ${upd.error.message}`);
      }
    }
    if (toInsert.length > 0) {
      const ins = await db.from("incidents").insert(toInsert);
      if (ins.error) throw new Error(`insert incidents: ${ins.error.message}`);
    }

    // Auto-resolve: previously open/reopened incidents not seen this run. Safe
    // because any still-problematic entity is always reloaded (open incidents
    // keep their event unreconciled; all ledgers are loaded every run).
    const resolveIds: string[] = [];
    for (const [key, ex] of existing) {
      if ((ex.status === "open" || ex.status === "reopened") && !seenKeys.has(key)) {
        resolveIds.push(ex.id);
      }
    }
    if (resolveIds.length > 0) {
      const upd = await db
        .from("incidents")
        .update({ status: "resolved", resolved_at: now.toISOString(), last_seen_run_id: runId })
        .in("id", resolveIds);
      if (upd.error) throw new Error(`auto-resolve: ${upd.error.message}`);
      resolved = resolveIds.length;
    }

    // Mark clean matches reconciled; keep mismatched events unreconciled.
    if (result.cleanEventIds.length > 0) {
      const upd = await db
        .from("financial_events")
        .update({ reconciled_at: now.toISOString() })
        .in("id", result.cleanEventIds);
      if (upd.error) throw new Error(`mark reconciled: ${upd.error.message}`);
    }
    if (result.incidentEventIds.length > 0) {
      const upd = await db
        .from("financial_events")
        .update({ reconciled_at: null })
        .in("id", result.incidentEventIds);
      if (upd.error) throw new Error(`unmark reconciled: ${upd.error.message}`);
    }

    await db
      .from("reconciliation_runs")
      .update({
        status: "succeeded",
        finished_at: new Date().toISOString(),
        financial_events_scanned: events.length,
        ledger_entries_scanned: ledgers.length,
        incidents_created: created,
        incidents_reopened: reopened,
        incidents_resolved: resolved,
      })
      .eq("id", runId);

    console.log(
      `[reconcile] ${triggerKey}: scanned ${events.length} events / ${ledgers.length} ledgers -> +${created} new, ${reopened} reopened, ${resolved} resolved`,
    );

    if (created + reopened > 0 && env.SLACK_WEBHOOK_URL) {
      await notifySlack(env.SLACK_WEBHOOK_URL, {
        triggerKey,
        created,
        reopened,
        resolved,
        events: events.length,
        ledgers: ledgers.length,
      }).catch((e) => console.error("[reconcile] slack notify failed:", e));
    }

    if (created > 0) {
      await notifyNewIncidents(
        db,
        ws,
        environment,
        created,
        toInsert.map((i) => ({
          type: String(i.type),
          subject_external_id: String(i.subject_external_id ?? "—"),
        })),
      );
    }

    return {
      runId,
      scannedEvents: events.length,
      scannedLedgers: ledgers.length,
      created,
      reopened,
      resolved,
    };
  } catch (err) {
    await db
      .from("reconciliation_runs")
      .update({
        status: "failed",
        finished_at: new Date().toISOString(),
        error_message: (err as Error).message,
      })
      .eq("id", runId);
    throw err;
  }
}

async function notifySlack(
  webhookUrl: string,
  s: { triggerKey: string; created: number; reopened: number; resolved: number; events: number; ledgers: number },
): Promise<void> {
  const text =
    `*Reconciliation ${s.triggerKey}* — scanned ${s.events} events / ${s.ledgers} ledger rows\n` +
    `:rotating_light: ${s.created} new · :recycle: ${s.reopened} reopened · :white_check_mark: ${s.resolved} resolved`;
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`slack responded ${res.status}`);
}
