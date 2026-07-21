import Link from "next/link";
import { requireStaff } from "@/lib/admin";
import { getOverview, envFilter, listEnvironments, type CustomerSummary } from "@/lib/oversight";
import { fmtAmount } from "@/lib/format";
import EnvScope from "./_components/EnvScope";

export const dynamic = "force-dynamic";

// Short relative age, e.g. "3h", "2d", "—".
function ago(iso: string | null, now: number): string {
  if (!iso) return "—";
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const STALE_MS = 3 * 60 * 60 * 1000;
const QUIET_MS = 7 * 24 * 60 * 60 * 1000;
const risk = (c: CustomerSummary) => c.openIncidents.critical * 3 + c.openIncidents.high;

export default async function AdminOverview({ searchParams }: { searchParams: { env?: string } }) {
  await requireStaff(); // defense in depth — never rely on the layout alone
  const now = Date.now();
  const { overview, customers } = await getOverview(now, envFilter(searchParams.env));
  const envs = await listEnvironments();

  const attention = customers
    .filter(
      (c) =>
        c.openIncidents.total > 0 ||
        c.lastReconcileFailed ||
        !c.lastReconcileAt ||
        now - new Date(c.lastReconcileAt).getTime() > STALE_MS ||
        (c.lastEventAt && now - new Date(c.lastEventAt).getTime() > QUIET_MS),
    )
    .sort((a, b) => risk(b) - risk(a) || b.openIncidents.total - a.openIncidents.total);

  const money = overview.moneyAtRisk;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Operator overview</h1>
          <div className="sub">Every customer workspace</div>
        </div>
        <EnvScope envs={envs} />
      </div>

      <div className="cards">
        <div className="card">
          <div className="k">Customers</div>
          <div className="v">{overview.totalCustomers}</div>
          <div className="foot">{overview.byStage.active} active · {overview.byStage.stripe_connected + overview.byStage.created} onboarding</div>
        </div>
        <div className="card">
          <div className="k">Open critical / high</div>
          <div className="v">{overview.openBySeverity.critical}<span className="foot"> / {overview.openBySeverity.high}</span></div>
          <div className="foot">{overview.openBySeverity.total} open all severities</div>
        </div>
        <div className="card">
          <div className="k">Money at risk</div>
          <div className="v sm">{money.length === 0 ? "—" : fmtAmount(money[0]!.minor, money[0]!.currency)}</div>
          <div className="foot">{money.length > 1 ? `+${money.length - 1} more currencies` : "under open incidents"}</div>
        </div>
        <div className="card">
          <div className="k">Needs a look</div>
          <div className="v">{overview.staleReconcile}</div>
          <div className="foot">{overview.quiet} gone quiet (7d)</div>
        </div>
      </div>

      {money.length > 1 && (
        <div className="panel">
          <h2>Money at risk by currency</h2>
          <div className="legend">
            {money.map((m) => (
              <span key={m.currency} className="li">{m.currency.toUpperCase()} <b>{fmtAmount(m.minor, m.currency)}</b></span>
            ))}
          </div>
        </div>
      )}

      <div className="page-head" style={{ marginTop: 26 }}>
        <h1 style={{ fontSize: 16 }}>Needs attention ({attention.length})</h1>
        <Link href="/admin/customers" className="small">All customers →</Link>
      </div>
      <div className="table-wrap">
        {attention.length === 0 ? (
          <p className="empty">Everyone&apos;s healthy — no open incidents or stale reconciles. 🎉</p>
        ) : (
          <table>
            <thead>
              <tr><th>Customer</th><th>Open</th><th>Last reconcile</th><th>Last event</th><th>Integration</th></tr>
            </thead>
            <tbody>
              {attention.map((c) => (
                <tr key={c.id} style={{ cursor: "pointer" }}>
                  <td>
                    <Link href={`/admin/customers/${c.id}`} className="idcode" style={{ background: "none", padding: 0 }}>{c.name}</Link>
                  </td>
                  <td>
                    {c.openIncidents.total === 0 ? <span className="muted">—</span> : (
                      <span style={{ display: "inline-flex", gap: 6 }}>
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
        )}
      </div>
    </>
  );
}
