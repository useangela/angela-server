import { getUser, getActiveWorkspace } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { fmtDate } from "@/lib/format";
import DeleteWorkspace from "../_components/DeleteWorkspace";

export const dynamic = "force-dynamic";

export default async function SettingsPage({ searchParams }: { searchParams: { error?: string } }) {
  const user = await getUser();
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const { data: conns } = await supabase
    .from("stripe_connections")
    .select("stripe_account_id,scope,status,livemode,connected_at")
    .eq("workspace_id", ws.id);
  const conn = conns?.[0] ?? null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <div className="sub">Workspace, notifications, and account</div>
        </div>
      </div>

      <div className="section-title">Workspace</div>
      <div className="rows">
        <div className="row"><span className="label">Name</span><span>{ws.name}</span></div>
        <div className="row"><span className="label">Signed in as</span><span className="mono small">{user?.email}</span></div>
        <div className="row"><span className="label">Payment provider</span><span>Stripe · <span className="idcode">{conn?.stripe_account_id ?? ws.stripe_account_id ?? "—"}</span></span></div>
        <div className="row"><span className="label">Access</span><span className="chip">{conn?.scope ?? "read_only"} · {conn?.livemode ? "live" : "test"}</span></div>
        <div className="row"><span className="label">Connected</span><span className="muted mono small">{fmtDate(conn?.connected_at ?? null)}</span></div>
      </div>

      <div className="section-title">Notifications <span className="soon">coming soon</span></div>
      <div className="rows dim">
        <div className="row"><span className="label">Email me when a new incident is detected</span><span className="toggle" /></div>
        <div className="row"><span className="label">Daily reconciliation report (PDF via email)</span><span className="toggle" /></div>
        <div className="row"><span className="label small muted">Delivered to {user?.email} via Resend. Wiring in progress.</span></div>
      </div>

      <div className="section-title danger-title">Danger zone</div>
      {searchParams.error && <p className="error" style={{ marginBottom: 12 }}>{searchParams.error}</p>}
      <div className="rows danger-panel">
        <div className="row">
          <div>
            <div>Delete this workspace</div>
            <div className="small muted">Permanently removes <b>{ws.name}</b> and all of its events, ledger entries, and incidents. This cannot be undone.</div>
          </div>
          <DeleteWorkspace workspaceName={ws.name} />
        </div>
      </div>
    </>
  );
}
