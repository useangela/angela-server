import { getDb, log, newId, runWithContext, addContext, fromPostgrestError } from "@angela/shared";
import { buildReportData } from "./report.js";
import { generatePdf } from "./pdf.js";
import { sendReport } from "./email.js";

export interface DailyReportResult {
  workspaceId: string;
  workspaceName: string;
  to: string | null;
  open: number;
  reconciled: number;
  via: string;
  path?: string;
}

// Build + deliver a daily report per workspace. With a workspaceId, just that one;
// otherwise every active workspace.
export async function handler(trigger?: { workspaceId?: string }): Promise<DailyReportResult[]> {
  // A scheduled report is a unit of work like any other: one id for the run.
  return runWithContext({ request_id: newId("report"), service: "daily-report" }, () => runReport(trigger));
}

async function runReport(trigger?: { workspaceId?: string }): Promise<DailyReportResult[]> {
  const db = getDb();

  let ids: string[];
  if (trigger?.workspaceId) {
    ids = [trigger.workspaceId];
  } else {
    const res = await db.from("workspaces").select("id").eq("onboarding_status", "active");
    if (res.error) throw fromPostgrestError(res.error, { table: "workspaces" });
    ids = (res.data ?? []).map((r) => r.id as string);
  }

  const out: DailyReportResult[] = [];
  for (const id of ids) {
    addContext({ workspace_id: id });
    // Recipients = whoever opted in (Settings → Notifications). Nobody opted in
    // means nobody gets emailed — we don't mail people who never asked.
    const prefs = await db
      .from("notification_prefs")
      .select("user_id")
      .eq("workspace_id", id)
      .eq("daily_report", true);
    const recipients: string[] = [];
    for (const p of (prefs.data ?? []) as { user_id: string }[]) {
      const u = await db.auth.admin.getUserById(p.user_id);
      const email = u.data.user?.email;
      if (email) recipients.push(email);
    }

    const data = await buildReportData(id);
    if (recipients.length === 0) {
      log.info("nobody subscribed — skipped", {
        code: "report_no_subscribers",
        workspace_name: data.workspaceName,
      });
      out.push({
        workspaceId: id,
        workspaceName: data.workspaceName,
        to: null,
        open: data.counts.open,
        reconciled: data.counts.reconciled,
        via: "skipped (no subscribers)",
      });
      continue;
    }

    const pdf = await generatePdf(data);
    const date = data.generatedAt.slice(0, 10);
    const slug = data.workspaceName.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    const filename = `${slug}-${date}.pdf`;
    const html =
      `<p>Daily reconciliation report for <strong>${data.workspaceName}</strong> (${date}).</p>` +
      `<p>${data.counts.open} open incident(s); ${data.counts.reconciled} records reconciled. Full report attached.</p>`;

    // One send per subscriber — the PDF is built once and reused.
    let last: { via: string; path?: string } = { via: "none" };
    for (const to of recipients) {
      last = await sendReport({
        to,
        subject: `Reconciliation report — ${data.workspaceName} (${date})`,
        html,
        pdf,
        filename,
      });
    }

    out.push({
      workspaceId: id,
      workspaceName: data.workspaceName,
      to: recipients.join(", "),
      open: data.counts.open,
      reconciled: data.counts.reconciled,
      via: last.via,
      path: last.path,
    });
    log.info("report delivered", {
      workspace_name: data.workspaceName,
      open: data.counts.open,
      reconciled: data.counts.reconciled,
      subscribers: recipients.length,
      via: last.via,
    });
  }
  return out;
}
