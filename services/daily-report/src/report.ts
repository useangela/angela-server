import { getDb, minorToDisplay } from "@angela/shared";

export interface ReportData {
  workspaceName: string;
  stripeAccount: string | null;
  generatedAt: string;
  run: {
    started_at: string;
    finished_at: string | null;
    financial_events_scanned: number;
    ledger_entries_scanned: number;
  } | null;
  counts: {
    open: number;
    bySeverity: Record<string, number>;
    reconciled: number;
    eventsTotal: number;
  };
  incidents: { type: string; severity: string; subject: string | null; message: string }[];
  reconciled: { external_id: string; event_type: string; amount_minor: number; currency: string; occurred_at: string }[];
}

const TYPE_LABEL: Record<string, string> = {
  payment_missing_ledger: "Payment missing from ledger",
  duplicate_ledger: "Duplicate ledger entry",
  missing_refund: "Missing refund",
  amount_mismatch: "Amount mismatch",
  currency_mismatch: "Currency mismatch",
};

export function money(minor: number, currency: string): string {
  return `${minorToDisplay(minor, currency)} ${currency.toUpperCase()}`;
}
export function labelFor(type: string): string {
  return TYPE_LABEL[type] ?? type;
}

// Gather everything the report needs for one workspace (service-role client).
export async function buildReportData(workspaceId: string): Promise<ReportData> {
  const db = getDb();

  const [ws, runRes, incRes, recRes, totalRes] = await Promise.all([
    db.from("workspaces").select("name,stripe_account_id").eq("id", workspaceId).single(),
    db.from("reconciliation_runs").select("*").eq("workspace_id", workspaceId).order("started_at", { ascending: false }).limit(1),
    db.from("incidents").select("type,severity,subject_external_id,evidence").eq("workspace_id", workspaceId).in("status", ["open", "reopened"]),
    db.from("financial_events").select("external_id,event_type,amount_minor,currency,occurred_at").eq("workspace_id", workspaceId).not("reconciled_at", "is", null).order("occurred_at", { ascending: false }).limit(200),
    db.from("financial_events").select("id", { count: "exact", head: true }).eq("workspace_id", workspaceId),
  ]);

  const run = runRes.data?.[0] ?? null;
  const incidents = (incRes.data ?? []).map((i) => ({
    type: i.type as string,
    severity: i.severity as string,
    subject: i.subject_external_id as string | null,
    message: ((i.evidence as { message?: string } | null)?.message as string) ?? labelFor(i.type as string),
  }));
  const bySeverity: Record<string, number> = {};
  for (const i of incidents) bySeverity[i.severity] = (bySeverity[i.severity] ?? 0) + 1;

  const reconciled = (recRes.data ?? []) as ReportData["reconciled"];

  return {
    workspaceName: (ws.data?.name as string) ?? "workspace",
    stripeAccount: (ws.data?.stripe_account_id as string | null) ?? null,
    generatedAt: new Date().toISOString(),
    run: run
      ? {
          started_at: run.started_at,
          finished_at: run.finished_at,
          financial_events_scanned: run.financial_events_scanned,
          ledger_entries_scanned: run.ledger_entries_scanned,
        }
      : null,
    counts: {
      open: incidents.length,
      bySeverity,
      reconciled: reconciled.length,
      eventsTotal: totalRes.count ?? 0,
    },
    incidents,
    reconciled,
  };
}
