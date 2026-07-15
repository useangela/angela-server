import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getWorkspaces, getEnvironments, getActiveEnvironment } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { TYPE_LABEL } from "@/lib/format";
import Sidebar from "./_components/Sidebar";
import NotificationBell from "./_components/NotificationBell";
import ThemeToggle from "./_components/ThemeToggle";
import EnvSwitcher from "./_components/EnvSwitcher";
import TopSearch from "./_components/TopSearch";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  if (ws.onboarding_status !== "active") redirect("/onboarding");

  const workspaces = await getWorkspaces();
  const envs = await getEnvironments(ws.id);
  const activeEnv = await getActiveEnvironment(ws.id);

  const supabase = createClient();
  const { data: recent } = await supabase
    .from("incidents")
    .select("id,type,severity,subject_external_id,evidence,created_at")
    .eq("workspace_id", ws.id)
    .eq("environment", activeEnv)
    .in("status", ["open", "reopened"])
    .order("created_at", { ascending: false })
    .limit(8);
  const notifications = (recent ?? []).map((i) => ({
    id: i.id as string,
    severity: i.severity as string,
    subject: i.subject_external_id as string | null,
    message:
      ((i.evidence as { message?: string } | null)?.message as string) ??
      TYPE_LABEL[i.type as string] ??
      (i.type as string),
  }));

  return (
    <div className="shell">
      <Sidebar
        workspaces={workspaces.map((w) => ({ id: w.id, name: w.name, stripe_account_id: w.stripe_account_id }))}
        activeId={ws.id}
        email={user.email ?? ""}
      />
      <div className="content">
        <div className="topbar-bar">
          <TopSearch />
          <EnvSwitcher envs={envs} active={activeEnv} />
          <ThemeToggle />
          <NotificationBell items={notifications} />
        </div>
        {children}
      </div>
    </div>
  );
}
