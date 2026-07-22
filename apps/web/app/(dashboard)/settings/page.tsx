import Link from "next/link";
import { getUser, getActiveWorkspace, getMyRole, getEnvironments, canManageKeys, canDeleteWorkspace } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import DeleteWorkspace from "../_components/DeleteWorkspace";
import NotifyToggle from "../_components/NotifyToggle";
import NotificationRecipients from "../_components/NotificationRecipients";
import ChangePassword from "../_components/ChangePassword";

export const dynamic = "force-dynamic";

export default async function SettingsPage({
  searchParams,
}: {
  // `error` belongs to the danger zone. Password failures never come through
  // here — they go back to the modal, which is the only place they're visible.
  searchParams: { error?: string; passwordchanged?: string };
}) {
  const user = await getUser();
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const role = await getMyRole(ws.id);
  const envs = await getEnvironments(ws.id);

  const supabase = createClient();
  const { data: prefs } = await supabase
    .from("notification_prefs")
    .select("incident_email,daily_report")
    .eq("workspace_id", ws.id)
    .maybeSingle();
  const incidentEmail = Boolean(prefs?.incident_email);
  const dailyReport = Boolean(prefs?.daily_report);
  const isAdmin = canManageKeys(role);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <div className="sub">Workspace, notifications, and your account</div>
        </div>
      </div>

      <div className="section-title">Workspace</div>
      <div className="rows">
        <div className="row"><span className="label">Name</span><span>{ws.name}</span></div>
        <div className="row">
          <span className="label">Environments</span>
          <span>{envs.map((e) => e.name).join(" · ") || "—"}</span>
        </div>
        <div className="row">
          <div>
            <div>Payment providers &amp; destinations</div>
            <div className="small muted">Connect and manage them in Integrations.</div>
          </div>
          <Link href="/integrations" className="btn-cancel" style={{ textDecoration: "none" }}>
            Integrations →
          </Link>
        </div>
      </div>

      <div className="section-title">Your account</div>
      {/* The password form lives in a modal, so its result has to land out here. */}
      {searchParams.passwordchanged && (
        <p className="notice" style={{ marginBottom: 12 }}>
          Password changed. Your other devices have been signed out.
        </p>
      )}
      <div className="rows">
        <div className="row"><span className="label">Signed in as</span><span className="mono small">{user?.email}</span></div>
        <div className="row"><span className="label">Your role</span><span style={{ textTransform: "capitalize" }}>{role ?? "—"}</span></div>
        <div className="row">
          <div>
            <div>Password</div>
            <div className="small muted">
              Changing it signs out your other devices. You&apos;ll need your current password.
            </div>
          </div>
          <ChangePassword />
        </div>
      </div>

      <div className="section-title">Notifications</div>
      {isAdmin ? (
        <>
          <p className="small muted" style={{ margin: "0 0 12px" }}>
            Choose which team members are emailed for each. Incident alerts fire once per
            reconciliation run that opens incidents; the daily report is a PDF digest.
          </p>
          <NotificationRecipients workspaceId={ws.id} />
        </>
      ) : (
        <div className="rows">
          <div className="row">
            <div>
              <div>Email me when a new incident is detected</div>
              <div className="small muted">One email per reconciliation run that opens incidents.</div>
            </div>
            <NotifyToggle kind="incident_email" enabled={incidentEmail} />
          </div>
          <div className="row">
            <div>
              <div>Daily reconciliation report (PDF)</div>
              <div className="small muted">A digest of discrepancies and records checked.</div>
            </div>
            <NotifyToggle kind="daily_report" enabled={dailyReport} />
          </div>
          <div className="row">
            <span className="label small">Delivered to {user?.email}.</span>
          </div>
        </div>
      )}

      {canDeleteWorkspace(role) && (
        <>
          <div className="section-title danger-title">Danger zone</div>
          {searchParams.error && <p className="error" style={{ marginBottom: 12 }}>{searchParams.error}</p>}
          <div className="rows danger-panel">
            <div className="row">
              <div>
                <div>Delete this workspace</div>
                <div className="small muted">
                  Permanently removes <b>{ws.name}</b> and all of its events, ledger entries, and
                  incidents — across every environment. This cannot be undone.
                </div>
              </div>
              <DeleteWorkspace workspaceName={ws.name} />
            </div>
          </div>
        </>
      )}
    </>
  );
}
