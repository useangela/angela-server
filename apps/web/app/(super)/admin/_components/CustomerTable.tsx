"use client";

import { useRouter } from "next/navigation";
import type { CustomerSummary } from "@/lib/oversight";

function ago(iso: string | null, now: number): string {
  if (!iso) return "—";
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const STAGE_CLASS: Record<string, string> = {
  active: "status-resolved",
  stripe_connected: "status-open",
  created: "status-ignored",
};

export default function CustomerTable({ rows, now }: { rows: CustomerSummary[]; now: number }) {
  const router = useRouter();
  if (rows.length === 0) {
    return <div className="table-wrap"><p className="empty">No customers match.</p></div>;
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Customer</th><th>Stage</th><th>Owner</th><th className="num">Seats</th>
            <th>Open</th><th>Last reconcile</th><th>Last event</th><th>Integration</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id} onClick={() => router.push(`/admin/customers/${c.id}`)} style={{ cursor: "pointer" }} title="Open customer">
              <td><span className="idcode" style={{ background: "none", padding: 0 }}>{c.name}</span></td>
              <td><span className={`status ${STAGE_CLASS[c.onboardingStatus] ?? "status-ignored"}`}>{c.onboardingStatus.replace(/_/g, " ")}</span></td>
              <td className="muted mono small">{c.ownerEmail ?? "—"}</td>
              <td className="num">{c.seats}</td>
              <td>
                {c.openIncidents.total === 0 ? <span className="muted">—</span> : (
                  <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                    {c.openIncidents.critical > 0 && <span className="sev sev-critical">{c.openIncidents.critical}</span>}
                    {c.openIncidents.high > 0 && <span className="sev sev-high">{c.openIncidents.high}</span>}
                    {c.openIncidents.medium + c.openIncidents.low > 0 && <span className="muted small">+{c.openIncidents.medium + c.openIncidents.low}</span>}
                  </span>
                )}
              </td>
              <td className={c.lastReconcileFailed || !c.lastReconcileAt ? "" : "muted"}>
                {c.lastReconcileFailed ? <span className="sev sev-high">failed</span> : <span className="mono small">{ago(c.lastReconcileAt, now)}</span>}
              </td>
              <td className="muted"><span className="mono small">{ago(c.lastEventAt, now)}</span></td>
              <td>{c.liveKey ? <span className="status status-resolved">live</span> : <span className="status status-open">no live key</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
