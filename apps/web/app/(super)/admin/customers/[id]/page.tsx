import Link from "next/link";
import { notFound } from "next/navigation";
import { requireStaff } from "@/lib/admin";
import { getCustomerDetail, envFilter, listEnvironments } from "@/lib/oversight";
import { fmtAmount, fmtDate, TYPE_LABEL } from "@/lib/format";
import EnvScope from "../../_components/EnvScope";

export const dynamic = "force-dynamic";

const STAGE_CLASS: Record<string, string> = {
  active: "status-resolved",
  stripe_connected: "status-open",
  created: "status-ignored",
};

export default async function CustomerDetailPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { env?: string };
}) {
  await requireStaff();
  const c = await getCustomerDetail(params.id, envFilter(searchParams.env));
  if (!c) notFound();
  const envs = await listEnvironments();

  const unmatched = c.unmatched.byCurrency.map((m) => fmtAmount(m.minor, m.currency)).join(" · ") || "—";
  const pastDue = c.pastDueSubs.reduce<Record<string, number>>((acc, s) => {
    acc[s.currency] = (acc[s.currency] ?? 0) + s.amount_minor;
    return acc;
  }, {});

  return (
    <>
      <div style={{ marginBottom: 8 }}>
        <Link href="/admin/customers" className="small">← Customers</Link>
      </div>
      <div className="page-head">
        <div>
          <h1>{c.name}</h1>
          <div className="sub">
            <span className={`status ${STAGE_CLASS[c.onboardingStatus] ?? "status-ignored"}`}>{c.onboardingStatus.replace(/_/g, " ")}</span>
            {" · "}owner {c.ownerEmail ?? "—"}{" · "}since {fmtDate(c.createdAt)}
          </div>
        </div>
        <EnvScope envs={envs} />
      </div>

      <div className="cards">
        <div className="card">
          <div className="k">Open incidents</div>
          <div className="v">{c.openIncidents.length}</div>
          <div className="foot">{c.openIncidents.filter((i) => i.severity === "critical" || i.severity === "high").length} critical/high</div>
        </div>
        <div className="card">
          <div className="k">Unmatched events</div>
          <div className="v">{c.unmatched.count}</div>
          <div className="foot">{unmatched}</div>
        </div>
        <div className="card">
          <div className="k">Past-due subscriptions</div>
          <div className="v">{c.pastDueSubs.length}</div>
          <div className="foot">{Object.entries(pastDue).map(([cur, m]) => fmtAmount(m, cur)).join(" · ") || "none"}</div>
        </div>
        <div className="card">
          <div className="k">Integration</div>
          <div className="v sm">{c.liveKey ? "live" : "no live key"}</div>
          <div className="foot">{c.keyCount} key{c.keyCount === 1 ? "" : "s"}{c.keyLastUsedAt ? ` · used ${fmtDate(c.keyLastUsedAt)}` : ""}</div>
        </div>
      </div>

      <div className="page-head" style={{ marginTop: 26 }}>
        <h1 style={{ fontSize: 16 }}>Open incidents ({c.openIncidents.length})</h1>
      </div>
      <div className="table-wrap">
        {c.openIncidents.length === 0 ? (
          <p className="empty">No open incidents.</p>
        ) : (
          <table>
            <thead><tr><th>Type</th><th>Severity</th><th>Subject</th><th>Opened</th></tr></thead>
            <tbody>
              {c.openIncidents.map((i) => (
                <tr key={i.id}>
                  <td>{TYPE_LABEL[i.type] ?? i.type}</td>
                  <td><span className={`sev sev-${i.severity}`}>{i.severity}</span></td>
                  <td><span className="idcode">{i.subject_external_id ?? "—"}</span></td>
                  <td className="muted mono small">{fmtDate(i.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="page-head" style={{ marginTop: 26 }}>
        <h1 style={{ fontSize: 16 }}>Reconciliation runs</h1>
      </div>
      <div className="table-wrap">
        {c.runs.length === 0 ? (
          <p className="empty">Never reconciled.</p>
        ) : (
          <table>
            <thead><tr><th>Status</th><th className="num">Scanned</th><th className="num">Opened</th><th className="num">Resolved</th><th>When</th></tr></thead>
            <tbody>
              {c.runs.map((r) => (
                <tr key={r.id}>
                  <td>{r.status === "failed" ? <span className="sev sev-high">failed</span> : <span className="status status-resolved">{r.status}</span>}</td>
                  <td className="num">{r.financial_events_scanned}</td>
                  <td className="num">{r.incidents_created}</td>
                  <td className="num">{r.incidents_resolved}</td>
                  <td className="muted mono small">{fmtDate(r.finished_at ?? r.started_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="page-head" style={{ marginTop: 26 }}>
        <h1 style={{ fontSize: 16 }}>Team ({c.members.length})</h1>
      </div>
      <div className="rows">
        {c.members.map((m) => (
          <div className="row" key={m.email}>
            <span className="mono small">{m.email}</span>
            <span style={{ textTransform: "capitalize" }}>{m.role}</span>
          </div>
        ))}
      </div>
    </>
  );
}
