import { getActiveWorkspace, getActiveEnvironment, getMyRole, canManageKeys } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { fmtDate } from "@/lib/format";
import RecordDeploy from "../_components/RecordDeploy";
import SuspectCallouts, { getOpenSuspects } from "../_components/SuspectCallouts";

export const dynamic = "force-dynamic";

interface DeployRow { id: string; release: string; deployed_at: string; source: string; }

export default async function ReleasesPage({ searchParams }: { searchParams: { error?: string; recorded?: string } }) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const environment = await getActiveEnvironment(ws.id);
  const canManage = canManageKeys(await getMyRole(ws.id));
  const suspects = await getOpenSuspects(ws.id, environment);
  const supabase = createClient();

  const { data: deployData } = await supabase
    .from("deploys").select("id,release,deployed_at,source")
    .eq("workspace_id", ws.id).eq("environment", environment)
    .order("deployed_at", { ascending: false }).limit(50);
  const deploys = (deployData ?? []) as DeployRow[];

  // window health per deploy: [deployed_at, next deploy or now)
  const health = await Promise.all(deploys.map(async (d, i) => {
    const start = d.deployed_at;
    const end = i === 0 ? new Date().toISOString() : deploys[i - 1]!.deployed_at;
    const [{ count: total }, { count: reconciled }, { count: incidents }] = await Promise.all([
      supabase.from("financial_events").select("id", { count: "exact", head: true })
        .eq("workspace_id", ws.id).eq("environment", environment).gte("occurred_at", start).lt("occurred_at", end),
      supabase.from("financial_events").select("id", { count: "exact", head: true })
        .eq("workspace_id", ws.id).eq("environment", environment).gte("occurred_at", start).lt("occurred_at", end)
        .not("reconciled_at", "is", null),
      supabase.from("incidents").select("id", { count: "exact", head: true })
        .eq("workspace_id", ws.id).eq("environment", environment).gte("created_at", start).lt("created_at", end),
    ]);
    const t = total ?? 0, r = reconciled ?? 0;
    return { total: t, matchRate: t ? Math.round((r / t) * 100) : null, incidents: incidents ?? 0 };
  }));

  return (
    <>
      <div className="page-head">
        <div><h1>Releases</h1><div className="sub">Deploys in {environment} and their reconciliation health</div></div>
        {canManage && <RecordDeploy environment={environment} />}
      </div>
      {searchParams.recorded && <div className="reveal-box"><div className="reveal-title">Deploy recorded in {environment}.</div></div>}
      {searchParams.error && <p className="error">{searchParams.error}</p>}
      <SuspectCallouts suspects={suspects} canManage={canManage} />
      <div className="table-wrap">
        {deploys.length === 0 ? (
          <p className="empty">No deploys recorded yet. Record one, or call <code>fi.recordDeploy(&quot;v2.3.0&quot;)</code> from your pipeline.</p>
        ) : (
          <table>
            <thead><tr><th>Release</th><th>Deployed</th><th>Source</th><th>Events</th><th>Match rate</th><th>Incidents</th></tr></thead>
            <tbody>
              {deploys.map((d, i) => (
                <tr key={d.id}>
                  <td><span className="idcode">{d.release}</span></td>
                  <td className="muted mono small">{fmtDate(d.deployed_at)}</td>
                  <td><span className="chip">{d.source}</span></td>
                  <td>{health[i]!.total}</td>
                  <td>{health[i]!.matchRate == null ? "—" : `${health[i]!.matchRate}%`}</td>
                  <td>{health[i]!.incidents}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
