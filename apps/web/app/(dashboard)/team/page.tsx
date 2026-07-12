import { getUser, getActiveWorkspace } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";
import { fmtDate } from "@/lib/format";
import { inviteTeammate } from "./actions";

export const dynamic = "force-dynamic";

export default async function TeamPage({
  searchParams,
}: {
  searchParams: { invited?: string; error?: string };
}) {
  const user = await getUser();
  const ws = await getActiveWorkspace();
  if (!ws) return null;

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
      </div>

      <div className="invite-card">
        <form action={inviteTeammate} className="invite-bar">
          <input name="email" type="email" placeholder="teammate@company.com" required />
          <select name="role" defaultValue="member">
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
          <button type="submit" className="btn-primary">Send invite</button>
        </form>
        {searchParams.invited && <p className="notice">Invited {searchParams.invited}. They now have access to {ws.name}.</p>}
        {searchParams.error && <p className="error">{searchParams.error}</p>}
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
    </>
  );
}
