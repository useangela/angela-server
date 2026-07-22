import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment, getMyRole, canManageKeys } from "@/lib/workspace";
import type { Incident, ReconciliationRun } from "@/lib/db";
import { SEVERITY_ORDER, SEVERITY_VARS, fmtDate } from "@/lib/format";
import IncidentTable from "./_components/IncidentTable";
import SuspectCallouts, { getOpenSuspects } from "./_components/SuspectCallouts";
import { getSilentSources } from "./_components/SourceHealth";

export const dynamic = "force-dynamic";

export default async function Overview() {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);
  const silentSources = await getSilentSources(ws.id, environment);
  const suspects = await getOpenSuspects(ws.id, environment);
  const canManage = canManageKeys(await getMyRole(ws.id));
  const [{ data: incidents }, { data: runs }, evTotal, evReconciled] = await Promise.all([
    supabase.from("incidents").select("*").eq("workspace_id", ws.id).eq("environment", environment).order("created_at", { ascending: false }),
    supabase.from("reconciliation_runs").select("*").eq("workspace_id", ws.id).order("started_at", { ascending: false }).limit(1),
    supabase.from("financial_events").select("id", { count: "exact", head: true }).eq("workspace_id", ws.id).eq("environment", environment),
    supabase.from("financial_events").select("id", { count: "exact", head: true }).eq("workspace_id", ws.id).eq("environment", environment).not("reconciled_at", "is", null),
  ]);

  const rows = (incidents ?? []) as Incident[];
  const run = (runs?.[0] ?? null) as ReconciliationRun | null;
  const open = rows.filter((r) => r.status === "open" || r.status === "reopened");
  const bySev = SEVERITY_ORDER.map((s) => ({ s, n: open.filter((r) => r.severity === s).length }));
  const denom = open.length || 1;

  return (
    <>
      {silentSources.length > 0 && (
        <div className="silent-banner">
          🔕 {silentSources.length === 1 ? "A source has" : `${silentSources.length} sources have`} gone silent in {environment}:{" "}
          <strong>{silentSources.join(", ")}</strong>. <a href="/integrations">Check source health →</a>
        </div>
      )}
      <SuspectCallouts suspects={suspects} canManage={canManage} />
      <div className="page-head">
        <div>
          <h1>Overview</h1>
          <div className="sub">Reconciliation health for your connected payment provider</div>
        </div>
        {run && <div className="run-pill"><span className="dot" />last run {fmtDate(run.finished_at ?? run.started_at)}</div>}
      </div>

      <div className="cards">
        <div className="card"><div className="k">Open incidents</div><div className="v">{open.length}</div><div className="foot">{rows.length} total</div></div>
        <div className="card"><div className="k">Critical</div><div className="v">{open.filter((r) => r.severity === "critical").length}</div><div className="foot">needs attention</div></div>
        <div className="card"><div className="k">Events reconciled</div><div className="v">{evReconciled.count ?? 0}<span className="foot"> / {evTotal.count ?? 0}</span></div><div className="foot">matched clean</div></div>
        <div className="card"><div className="k">Last run</div><div className="v sm">{run ? run.status : "—"}</div><div className="foot">{run ? `+${run.incidents_created} new` : "not run yet"}</div></div>
      </div>

      <div className="panel">
        <h2>Open incidents by severity</h2>
        <div className="dist">
          {bySev.filter((b) => b.n > 0).map((b) => (
            <span key={b.s} style={{ width: `${(b.n / denom) * 100}%`, background: SEVERITY_VARS[b.s] }} />
          ))}
        </div>
        <div className="legend">
          {bySev.map((b) => (
            <span key={b.s} className="li"><span className="swatch" style={{ background: SEVERITY_VARS[b.s] }} />{b.s} <b>{b.n}</b></span>
          ))}
        </div>
      </div>

      <div className="page-head">
        <h1 style={{ fontSize: 16 }}>Recent incidents</h1>
        <Link href="/incidents" className="small">View all →</Link>
      </div>
      <IncidentTable rows={rows.slice(0, 5)} />
    </>
  );
}
