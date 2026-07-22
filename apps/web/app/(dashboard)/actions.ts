"use server";

import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { serviceClient } from "@/lib/supabase/service";

/**
 * Create a new workspace and switch into it. create_workspace() makes the caller
 * its owner (SECURITY DEFINER) and returns the new id.
 *
 * The new workspace starts ACTIVE — it skips the first-run onboarding (create +
 * connect Stripe). Onboarding is a welcome flow for a user's very first
 * workspace; an existing user adding another already knows the product, and
 * Stripe Connect is optional (you can ingest via the SDK/webhook and connect
 * later from Integrations). Leaving it non-active would bounce every dashboard
 * page to /onboarding, where the workspace switcher isn't rendered — trapping
 * the user with no way back to their other workspaces.
 *
 * Then hand off to the switch route handler, which sets the active-workspace
 * cookie reliably on the redirect (a server action + redirect can't set cookies
 * as dependably).
 */
export async function createWorkspace(formData: FormData) {
  const name = String(formData.get("name") ?? "").trim();
  if (!name) redirect(`/?wserror=${encodeURIComponent("Give the workspace a name.")}`);

  const supabase = createClient();
  const { data, error } = await supabase.rpc("create_workspace", { p_name: name });
  if (error || !data) {
    redirect(`/?wserror=${encodeURIComponent(error?.message ?? "Could not create the workspace.")}`);
  }

  await serviceClient().from("workspaces").update({ onboarding_status: "active" }).eq("id", data);

  redirect(`/api/workspace/switch?id=${data}`);
}
