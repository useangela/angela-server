import { getUser, getWorkspace } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { signOut } from "@/app/auth-actions";
import { fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const user = await getUser();
  const ws = await getWorkspace();
  const supabase = createClient();
  const { data: conns } = await supabase
    .from("stripe_connections")
    .select("stripe_account_id,scope,status,livemode,connected_at");
  const conn = conns?.[0] ?? null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <div className="sub">Workspace and Stripe connection</div>
        </div>
      </div>

      <div className="rows">
        <div className="row"><span className="label">Workspace</span><span>{ws?.name}</span></div>
        <div className="row"><span className="label">Signed in as</span><span className="mono small">{user?.email}</span></div>
        <div className="row"><span className="label">Onboarding</span><span className="status status-resolved">{ws?.onboarding_status}</span></div>
        <div className="row"><span className="label">Stripe account</span><span className="idcode">{conn?.stripe_account_id ?? ws?.stripe_account_id ?? "—"}</span></div>
        <div className="row"><span className="label">Access</span><span className="chip">{conn?.scope ?? "read_only"} · {conn?.livemode ? "live" : "test"}</span></div>
        <div className="row"><span className="label">Connected</span><span className="muted mono small">{fmtDate(conn?.connected_at ?? null)}</span></div>
      </div>

      <div style={{ marginTop: 20 }}>
        <form action={signOut}>
          <button className="signout" style={{ maxWidth: 160 }} type="submit">Sign out</button>
        </form>
      </div>
    </>
  );
}
