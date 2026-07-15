import { getUser, getActiveWorkspace, getMyRole } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";
import { fmtDate } from "@/lib/format";
import { inviteTeammate, createUser } from "./actions";
import RemoveUser from "../_components/RemoveUser";

export const dynamic = "force-dynamic";

export default async function TeamPage({
  searchParams,
}: {
  searchParams: { invited?: string; created?: string; removed?: string; error?: string };
}) {
  const user = await getUser();
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const myRole = await getMyRole(ws.id);
  const manage = myRole === "owner" || myRole === "admin";

  const svc = serviceClient();
  const { data: members } = await svc
    .from("workspace_members")
    .select("user_id,role,created_at")
    .eq("workspace_id", ws.id);
  const { data: userList } = await svc.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const byId = new Map((userList?.users ?? []).map((u) => [u.id, u]));
  const rows = (members ?? []).sort((a, b) => (a.role === "owner" ? -1 : 1));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Team</h1>
          <div className="sub">People with access to {ws.name}</div>
        </div>
      </div>

      {searchParams.error && <p className="error" style={{ marginBottom: 12 }}>{searchParams.error}</p>}
      {searchParams.invited && <p className="notice" style={{ marginBottom: 12 }}>Invited {searchParams.invited}.</p>}
      {searchParams.created && <p className="notice" style={{ marginBottom: 12 }}>Created {searchParams.created}. They can sign in now.</p>}
      {searchParams.removed && <p className="notice" style={{ marginBottom: 12 }}>Access removed.</p>}

      {manage ? (
        <>
          <div className="section-title">Invite by email</div>
          <div className="invite-card">
            <form action={inviteTeammate} className="invite-bar">
              <input name="email" type="email" placeholder="teammate@company.com" required />
              <select name="role" defaultValue="member">
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </select>
              <button type="submit" className="btn-primary">Send invite</button>
            </form>
            <p className="muted small" style={{ margin: "10px 2px 0" }}>
              They set their own password — the safer default.
            </p>
          </div>

          <div className="section-title">Create a user directly</div>
          <CreateUserCard canMintOwner={myRole === "owner"} />
        </>
      ) : (
        <p className="muted small" style={{ margin: "0 2px 14px" }}>
          Only owners and admins can add or remove people.
        </p>
      )}

      <div className="section-title">Members ({rows.length})</div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Member</th><th>Name</th><th>Role</th><th>Added</th>{manage && <th></th>}</tr>
          </thead>
          <tbody>
            {rows.map((m) => {
              const u = byId.get(m.user_id);
              const email = u?.email ?? m.user_id;
              const name = (u?.user_metadata as { name?: string } | undefined)?.name ?? "—";
              return (
                <tr key={m.user_id}>
                  <td>
                    <span className="idcode">{email}</span>
                    {m.user_id === user?.id && <span className="you">you</span>}
                  </td>
                  <td className="muted">{name}</td>
                  <td style={{ textTransform: "capitalize" }}>{m.role}</td>
                  <td className="muted mono small">{fmtDate(m.created_at)}</td>
                  {manage && (
                    <td style={{ textAlign: "right" }}>
                      {/* Owners are immutable, and you can't remove yourself. */}
                      {m.user_id !== user?.id && m.role !== "owner" && (
                        <RemoveUser userId={m.user_id} email={email} role={m.role} />
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

// Server component wrapper so the form action stays a server action.
function CreateUserCard({ canMintOwner }: { canMintOwner: boolean }) {
  return (
    <div className="invite-card">
      <form action={createUser} className="invite-bar">
        <input name="name" type="text" placeholder="Full name" />
        <input name="email" type="email" placeholder="person@company.com" required />
        <input name="password" type="password" placeholder="Temporary password" required minLength={8} autoComplete="new-password" />
        <select name="role" defaultValue="member">
          <option value="viewer">Viewer</option>
          <option value="member">Member</option>
          <option value="admin">Admin</option>
          {canMintOwner && <option value="owner">Owner</option>}
        </select>
        <button type="submit" className="btn-primary">Create user</button>
      </form>
      <p className="muted small" style={{ margin: "10px 2px 0" }}>
        Creates the account immediately, email pre-confirmed. You&apos;ll know their password, and the
        address is never verified — prefer the invite above unless you&apos;re provisioning an account
        deliberately. Ask them to change it after first sign-in.
      </p>
    </div>
  );
}
