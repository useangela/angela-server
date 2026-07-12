import { getUser, getActiveWorkspace } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";
import { fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function TeamPage() {
  const user = await getUser();
  const ws = await getActiveWorkspace();
  if (!ws) return null;

  // Service client to resolve member emails (auth.users isn't exposed via RLS).
  const svc = serviceClient();
  const { data: members } = await svc
    .from("workspace_members")
    .select("user_id,role,created_at")
    .eq("workspace_id", ws.id);
  const { data: userList } = await svc.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const emailById = new Map((userList?.users ?? []).map((u) => [u.id, u.email ?? "—"]));

  const rows = (members ?? []).sort((a, b) => (a.role === "owner" ? -1 : 1));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Team</h1>
          <div className="sub">People with access to {ws.name}</div>
        </div>
        <span className="btn-ghost disabled" title="Coming soon">Invite teammate <span className="soon">soon</span></span>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Member</th><th>Role</th><th>Added</th></tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.user_id}>
                <td>
                  <span className="idcode">{emailById.get(m.user_id) ?? m.user_id}</span>
                  {m.user_id === user?.id && <span className="you">you</span>}
                </td>
                <td style={{ textTransform: "capitalize" }}>{m.role}</td>
                <td className="muted mono small">{fmtDate(m.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small" style={{ marginTop: 12 }}>
        Email invitations for new users are coming soon.
      </p>
    </>
  );
}
