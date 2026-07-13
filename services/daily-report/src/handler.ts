import { getDb } from "@fin/shared";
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
  const db = getDb();

  let ids: string[];
  if (trigger?.workspaceId) {
    ids = [trigger.workspaceId];
  } else {
    const res = await db.from("workspaces").select("id").eq("onboarding_status", "active");
    ids = (res.data ?? []).map((r) => r.id as string);
  }

  const out: DailyReportResult[] = [];
  for (const id of ids) {
    const data = await buildReportData(id);
    const pdf = await generatePdf(data);

    // Recipient = workspace owner.
    const owner = await db.from("workspaces").select("owner_user_id").eq("id", id).single();
    const uid = owner.data?.owner_user_id as string | null;
    let to: string | null = null;
    if (uid) {
      const u = await db.auth.admin.getUserById(uid);
      to = u.data.user?.email ?? null;
    }

    const date = data.generatedAt.slice(0, 10);
    const slug = data.workspaceName.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    const filename = `${slug}-${date}.pdf`;
    const html =
      `<p>Daily reconciliation report for <strong>${data.workspaceName}</strong> (${date}).</p>` +
      `<p>${data.counts.open} open incident(s); ${data.counts.reconciled} records reconciled. Full report attached.</p>`;

    const r = await sendReport({
      to,
      subject: `Reconciliation report — ${data.workspaceName} (${date})`,
      html,
      pdf,
      filename,
    });

    out.push({
      workspaceId: id,
      workspaceName: data.workspaceName,
      to,
      open: data.counts.open,
      reconciled: data.counts.reconciled,
      via: r.via,
      path: r.path,
    });
    console.log(`[daily-report] ${data.workspaceName}: ${data.counts.open} open, ${data.counts.reconciled} reconciled → ${r.via}`);
  }
  return out;
}
