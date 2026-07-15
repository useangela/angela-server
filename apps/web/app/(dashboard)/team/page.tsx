import { getUser, getActiveWorkspace, getMyRole } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";
import { fmtDate } from "@/lib/format";
import AddPeople from "../_components/AddPeople";
import MemberActions from "../_components/MemberActions";

export const dynamic = "force-dynamic";

export default async function TeamPage({
  searchParams,
}: {
  searchParams: { invited?: string; created?: string; removed?: string; rolechanged?: string; error?: string };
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
          <div className="sub">
            {rows.length} {rows.length === 1 ? "person has" : "people have"} access to {ws.name}
          </div>
        </div>
        {manage && <AddPeople />}
      </div>

      {searchParams.error && <p className="error" style={{ marginBottom: 12 }}>{searchParams.error}</p>}
      {searchParams.invited && <p className="notice" style={{ marginBottom: 12 }}>Invited {searchParams.invited}.</p>}
      {searchParams.created && <p className="notice" style={{ marginBottom: 12 }}>Created {searchParams.created}. They can sign in now.</p>}
      {searchParams.removed && <p className="notice" style={{ marginBottom: 12 }}>Access removed.</p>}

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
                      {/* Owners are immutable; you can't act on yourself; an admin
                          can't touch another admin. */}
                      <MemberActions
                        userId={m.user_id}
                        email={email}
                        role={m.role}
                        canChangeRole={
                          m.role !== "owner" &&
                          m.user_id !== user?.id &&
                          !(myRole !== "owner" && m.role === "admin")
                        }
                        canRemove={
                          m.role !== "owner" &&
                          m.user_id !== user?.id &&
                          !(myRole !== "owner" && m.role === "admin")
                        }
                      />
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
