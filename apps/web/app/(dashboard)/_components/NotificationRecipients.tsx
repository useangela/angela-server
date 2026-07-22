import { serviceClient } from "@/lib/supabase/service";
import RecipientToggle from "./RecipientToggle";

// Admin view: every team member with a switch per notification kind. Reads
// through the service client (notification_prefs RLS only exposes your OWN row),
// so it's rendered only for owner/admin — the page gates it.
export default async function NotificationRecipients({ workspaceId }: { workspaceId: string }) {
  const svc = serviceClient();
  const [membersRes, prefsRes, usersRes] = await Promise.all([
    svc.from("workspace_members").select("user_id,role").eq("workspace_id", workspaceId),
    svc.from("notification_prefs").select("user_id,incident_email,daily_report").eq("workspace_id", workspaceId),
    svc.auth.admin.listUsers({ page: 1, perPage: 1000 }),
  ]);

  const emailOf = new Map((usersRes.data?.users ?? []).map((u) => [u.id, u.email ?? u.id]));
  const prefOf = new Map(
    ((prefsRes.data ?? []) as { user_id: string; incident_email: boolean; daily_report: boolean }[]).map((p) => [
      p.user_id,
      p,
    ]),
  );
  // Owner first, then the rest — matches the Team page ordering.
  const members = ((membersRes.data ?? []) as { user_id: string; role: string }[]).sort((a, b) =>
    a.role === "owner" ? -1 : b.role === "owner" ? 1 : 0,
  );

  return (
    <div className="rows">
      <div className="recip-row recip-head">
        <span>Team member</span>
        <span>Incident alerts</span>
        <span>Daily report</span>
      </div>
      {members.map((m) => {
        const p = prefOf.get(m.user_id);
        return (
          <div className="row recip-row" key={m.user_id}>
            <div>
              <div className="idcode">{emailOf.get(m.user_id) ?? m.user_id}</div>
              <div className="small muted" style={{ textTransform: "capitalize" }}>{m.role}</div>
            </div>
            <RecipientToggle userId={m.user_id} kind="incident_email" enabled={Boolean(p?.incident_email)} />
            <RecipientToggle userId={m.user_id} kind="daily_report" enabled={Boolean(p?.daily_report)} />
          </div>
        );
      })}
    </div>
  );
}
