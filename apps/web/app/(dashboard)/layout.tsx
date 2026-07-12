import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getWorkspaces } from "@/lib/workspace";
import Sidebar from "./_components/Sidebar";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  if (ws.onboarding_status !== "active") redirect("/onboarding");

  const workspaces = await getWorkspaces();

  return (
    <div className="shell">
      <Sidebar
        workspaces={workspaces.map((w) => ({ id: w.id, name: w.name, stripe_account_id: w.stripe_account_id }))}
        activeId={ws.id}
        email={user.email ?? ""}
      />
      <div className="content">{children}</div>
    </div>
  );
}
