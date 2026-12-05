import {
  getEnv,
  getDb,
  sendMail,
  log,
  newId,
  runWithContext,
  currentContext,
  addContext,
  fromPostgrestError,
  toFinError,
  TransientError,
} from "@angela/shared";
import type { FinancialEvent, LedgerEntry, Subscription, LogContext } from "@angela/shared";
import { reconcile } from "./engine.js";
import { detectSuspectDeploys } from "./suspect.js";
import { assessSourceHealth } from "./source-health.js";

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
    log.warn("incident notification failed (run unaffected)", { err: toFinError(err) });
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
  // The worker's answer to a request_id: one id for the whole sweep, and each
  // workspace/environment run below gets its own id linked back via sweep_id.
  const sweep: LogContext = { request_id: newId("sweep"), service: "reconcile" };
  return runWithContext(sweep, () => runSweep(triggerKey));
}

async function runSweep(triggerKey?: string): Promise<ReconcileResult[]> {
  const startedAt = Date.now();
  const db = getDb();
  const wsRes = await db.from("workspaces").select("id,name,onboarding_status");
  if (wsRes.error) throw fromPostgrestError(wsRes.error, { table: "workspaces" });

  const results: ReconcileResult[] = [];
  let failed = 0;
  for (const w of (wsRes.data ?? []) as { id: string; name: string; onboarding_status: string }[]) {
    if (w.onboarding_status !== "active") continue; // skip half-onboarded workspaces
    const envRes = await db.from("workspace_environments").select("slug").eq("workspace_id", w.id);
    if (envRes.error) {
      log.warn("load environments failed — falling back to test", {
        err: fromPostgrestError(envRes.error, { workspace_id: w.id, table: "workspace_environments" }),
      });
    }
    const slugs = ((envRes.data ?? []) as { slug: string }[]).map((e) => e.slug);
    for (const environment of slugs.length > 0 ? slugs : ["test"]) {
      try {
        const r = await handler({
          workspaceId: w.id,
          environment,
          ...(triggerKey ? { triggerKey: `${triggerKey}:${environment}` } : {}),
        });
        if (r) results.push(r);
        await detectSuspectDeploys(db, w.id, environment, new Date());
        await assessSourceHealth(db, w.id, environment, new Date());
      } catch (err) {
        // One workspace/environment must never sink the rest of the sweep.
        failed++;
        log.error("workspace/environment run failed (sweep continues)", {
          err: toFinError(err, { workspace_id: w.id, environment }),
          workspace_id: w.id,
          workspace_name: w.name,
          environment,
        });
      }
    }
  }
  log.info("sweep complete", {
    pairs: results.length,
    failed,
    incidents_created: results.reduce((n, r) => n + r.created, 0),
    duration_ms: Date.now() - startedAt,
  });
  return results;
}

export async function handler(
  trigger?: { triggerKey?: string; workspaceId?: string; environment?: string },
): Promise<ReconcileResult | null> {
  const env = getEnv();
  const ws = trigger?.workspaceId ?? env.WORKSPACE_ID;
  // Reconciliation is scoped to one environment — test traffic must never match
  // against production. Each environment gets its own run per tick.
  const environment = trigger?.environment ?? "test";
  const now = new Date();
  const triggerKey = trigger?.triggerKey ?? `${hourBucket(now)}:${environment}`;

  // This worker has no request to correlate on, so the run is the unit: one id
  // on every line this run emits, carrying the trigger_key that identifies it
  // in the database. A sweep parent (if any) stays linked via sweep_id.
  const parent = currentContext();
  const ctx: LogContext = {
    ...(parent ? { sweep_id: parent.request_id } : {}),
    request_id: newId("run"),
    service: "reconcile",
    workspace_id: ws,
    environment,
    trigger_key: triggerKey,
  };
  return runWithContext(ctx, () => runOne(env, ws, environment, now, triggerKey));
}

async function runOne(
  env: ReturnType<typeof getEnv>,
  ws: string,
  environment: string,
  now: Date,
  triggerKey: string,
): Promise<ReconcileResult | null> {
  const db = getDb();
  const startedAt = Date.now();
  const lookbackStart = new Date(now.getTime() - env.RECONCILE_LOOKBACK_MINUTES * 60_000);

  // Open the run (idempotent per trigger_key).
  const runIns = await db
    .from("reconciliation_runs")
    .insert({
      workspace_id: ws,
      environment,
      status: "running",
      window_start: lookbackStart.toISOString(),
      window_end: now.toISOString(),
      trigger_key: triggerKey,
    })
    .select("id")
    .single();
  if (runIns.error) {
    if (runIns.error.code === "23505") {
      log.info("run already exists — skipping", { code: "run_duplicate_tick" });
      return null;
    }
    throw fromPostgrestError(runIns.error, { table: "reconciliation_runs", op: "open run" });
  }
  const runId = runIns.data.id as string;
  // From here on every line in this run carries run_id without being handed it.
  addContext({ run_id: runId });
  log.info("run opened", { window_start: lookbackStart.toISOString(), window_end: now.toISOString() });

  try {
    // Load candidate events (unreconciled OR recent) + all ledger rows.
    const evRes = await db
      .from("financial_events")
      .select("*")
      .eq("workspace_id", ws)
      .eq("environment", environment)
      .or(`reconciled_at.is.null,occurred_at.gte.${lookbackStart.toISOString()}`);
    if (evRes.error) throw fromPostgrestError(evRes.error, { table: "financial_events", op: "load events" });
    const events = (evRes.data ?? []) as FinancialEvent[];

    const lgRes = await db
      .from("ledger_entries")
      .select("*")
      .eq("workspace_id", ws)
      .eq("environment", environment);
    if (lgRes.error) throw fromPostgrestError(lgRes.error, { table: "ledger_entries", op: "load ledgers" });
    const ledgers = (lgRes.data ?? []) as LedgerEntry[];

    // Live subscriptions only — the missed-charge rule is about money that
    // should still be arriving.
    const subRes = await db
      .from("subscriptions")
      .select("*")
      .eq("workspace_id", ws)
      .eq("environment", environment)
      .in("status", ["active", "past_due"]);
    if (subRes.error) throw fromPostgrestError(subRes.error, { table: "subscriptions", op: "load subscriptions" });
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
    if (exRes.error) throw fromPostgrestError(exRes.error, { table: "incidents", op: "load incidents" });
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
        if (upd.error) {
          throw fromPostgrestError(upd.error, {
            table: "incidents",
            op: "update incident",
            incident_id: ex.id,
            dedupe_key: inc.dedupe_key,
          });
        }
      }
    }
    if (toInsert.length > 0) {
      const ins = await db.from("incidents").insert(toInsert);
      if (ins.error) {
        throw fromPostgrestError(ins.error, { table: "incidents", op: "insert incidents", count: toInsert.length });
      }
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
      if (upd.error) {
        throw fromPostgrestError(upd.error, { table: "incidents", op: "auto-resolve", count: resolveIds.length });
      }
      resolved = resolveIds.length;
    }

    // Mark clean matches reconciled; keep mismatched events unreconciled.
    if (result.cleanEventIds.length > 0) {
      const upd = await db
        .from("financial_events")
        .update({ reconciled_at: now.toISOString() })
        .in("id", result.cleanEventIds);
      if (upd.error) {
        throw fromPostgrestError(upd.error, { table: "financial_events", op: "mark reconciled" });
      }
    }
    if (result.incidentEventIds.length > 0) {
      const upd = await db
        .from("financial_events")
        .update({ reconciled_at: null })
        .in("id", result.incidentEventIds);
      if (upd.error) {
        throw fromPostgrestError(upd.error, { table: "financial_events", op: "unmark reconciled" });
      }
    }

    const done = await db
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
    if (done?.error) {
      // The work landed; only the bookkeeping didn't. Don't fail the run — but
      // don't let it look stuck at "running" without a word, either.
      log.warn("could not mark run succeeded — it will look stuck at 'running'", {
        err: fromPostgrestError(done.error, { table: "reconciliation_runs", op: "mark succeeded" }),
        code: "run_status_stuck",
      });
    }

    log.info("run succeeded", {
      scanned_events: events.length,
      scanned_ledgers: ledgers.length,
      incidents_created: created,
      incidents_reopened: reopened,
      incidents_resolved: resolved,
      duration_ms: Date.now() - startedAt,
    });

    if (created + reopened > 0 && env.SLACK_WEBHOOK_URL) {
      await notifySlack(env.SLACK_WEBHOOK_URL, {
        triggerKey,
        created,
        reopened,
        resolved,
        events: events.length,
        ledgers: ledgers.length,
      }).catch((e) => log.warn("slack notify failed (run unaffected)", { err: toFinError(e) }));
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
    const fin = toFinError(err, { workspace_id: ws, environment });
    log.error("run failed", { err: fin, duration_ms: Date.now() - startedAt });
    const upd = await db
      .from("reconciliation_runs")
      .update({
        status: "failed",
        finished_at: new Date().toISOString(),
        // Keep the stable code on the row too, so a failed run in the UI can be
        // joined to its log lines by code + run_id.
        error_message: `[${fin.code}] ${fin.message}`,
      })
      .eq("id", runId);
    if (upd?.error) {
      log.error("could not mark run failed — it will look stuck at 'running'", {
        err: fromPostgrestError(upd.error, { table: "reconciliation_runs", op: "mark failed" }),
        code: "run_status_stuck",
      });
    }
    throw fin;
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
  if (!res.ok) {
    throw new TransientError("upstream_unavailable", `slack responded ${res.status}`, {
      upstream: "slack",
      status: res.status,
    });
  }
}
