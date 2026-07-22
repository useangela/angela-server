"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";

/**
 * Create a new workspace and switch into it. create_workspace() makes the caller
 * its owner (SECURITY DEFINER); the RPC returns the new id. We then hand off to
 * the switch route handler, which sets the active-workspace cookie reliably on
 * the redirect (a server action + redirect can't set cookies as dependably).
 */
export async function createWorkspace(formData: FormData) {
  const name = String(formData.get("name") ?? "").trim();
  if (!name) redirect(`/?wserror=${encodeURIComponent("Give the workspace a name.")}`);

  const supabase = createClient();
  const { data, error } = await supabase.rpc("create_workspace", { p_name: name });
  if (error || !data) {
    redirect(`/?wserror=${encodeURIComponent(error?.message ?? "Could not create the workspace.")}`);
  }

  redirect(`/api/workspace/switch?id=${data}`);
}
