"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, ACTIVE_WS_COOKIE } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";

// Delete the active workspace and all of its data. Irreversible. Requires the
// caller to re-type the workspace name (also enforced client-side in the modal).
export async function deleteWorkspace(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace(); // RLS => only a workspace the user belongs to
  if (!ws) redirect("/onboarding");

  const confirm = String(formData.get("confirm") ?? "").trim();
  if (confirm !== ws.name) {
    redirect(`/settings?error=${encodeURIComponent("Type the workspace name exactly to confirm deletion")}`);
  }

  const svc = serviceClient();
  const id = ws.id;
  // FK-safe order: incidents reference events/ledgers/runs.
  await svc.from("incidents").delete().eq("workspace_id", id);
  await svc.from("reconciliation_runs").delete().eq("workspace_id", id);
  await svc.from("financial_events").delete().eq("workspace_id", id);
  await svc.from("ledger_entries").delete().eq("workspace_id", id);
  await svc.from("raw_events").delete().eq("workspace_id", id);
  await svc.from("stripe_connections").delete().eq("workspace_id", id);
  await svc.from("workspace_members").delete().eq("workspace_id", id);
  await svc.from("workspaces").delete().eq("id", id);

  cookies().delete(ACTIVE_WS_COOKIE);
  redirect("/");
}
