"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";

const KINDS = ["incident_email", "daily_report"] as const;
type Kind = (typeof KINDS)[number];

/** Toggle one of the caller's own notification preferences. */
export async function setNotificationPref(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");

  const kind = String(formData.get("kind") ?? "") as Kind;
  if (!KINDS.includes(kind)) return;
  const enabled = String(formData.get("enabled") ?? "") === "true";

  // Preferences are personal — always scoped to the caller, never a passed-in id.
  const svc = serviceClient();
  await svc.from("notification_prefs").upsert(
    {
      workspace_id: ws.id,
      user_id: user.id,
      [kind]: enabled,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "workspace_id,user_id" },
  );

  revalidatePath("/settings");
}
