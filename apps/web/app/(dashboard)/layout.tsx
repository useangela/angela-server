import { redirect } from "next/navigation";
import { getUser, getWorkspace } from "@/lib/workspace";
import Sidebar from "./_components/Sidebar";

export const dynamic = "force-dynamic";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getWorkspace();
  if (!ws) redirect("/onboarding");
  if (ws.onboarding_status !== "active") redirect("/onboarding");

  return (
    <div className="shell">
      <Sidebar
        workspaceName={ws.name}
        stripeAccount={ws.stripe_account_id}
        email={user.email ?? ""}
      />
      <div className="content">{children}</div>
    </div>
  );
}
