"use server";

import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getActiveEnvironment, getMyRole, canManageKeys } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";

export async function recordDeploy(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  if (!canManageKeys(await getMyRole(ws.id))) {
    redirect(`/releases?error=${encodeURIComponent("You don't have permission to record a deploy.")}`);
  }
  const release = String(formData.get("release") ?? "").trim();
  if (!release || release.length > 200) {
    redirect(`/releases?error=${encodeURIComponent("Enter a release label (e.g. v2.3.0 or a git SHA).")}`);
  }
  const environment = await getActiveEnvironment(ws.id);
  await serviceClient().from("deploys").insert({
    workspace_id: ws.id, environment, release, source: "dashboard", created_by: user.id,
  });
  redirect(`/releases?recorded=${Date.now()}`);
}

export async function dismissSuspect(formData: FormData) {
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  if (!canManageKeys(await getMyRole(ws.id))) redirect("/releases");
  const id = String(formData.get("id") ?? "");
  if (id) {
    await serviceClient().from("suspect_deploys").update({ status: "dismissed" }).eq("id", id).eq("workspace_id", ws.id);
  }
  redirect("/releases");
}
