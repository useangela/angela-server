"use server";

import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { serviceClient } from "@/lib/supabase/service";

export async function inviteTeammate(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const role = String(formData.get("role") ?? "member") === "admin" ? "admin" : "member";
  if (!email) redirect("/team?error=Enter+an+email");

  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");

  // Only owners/admins can invite.
  const supabase = createClient();
  const { data: me } = await supabase
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", ws.id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (!me || (me.role !== "owner" && me.role !== "admin")) {
    redirect("/team?error=Only+owners+or+admins+can+invite");
  }

  const svc = serviceClient();
  const { data: list } = await svc.auth.admin.listUsers({ page: 1, perPage: 1000 });
  let target = list?.users.find((u) => u.email?.toLowerCase() === email);

  // New person -> send an invite email (Mailpit locally). Existing -> just grant access.
  if (!target) {
    const { data: inv, error: invErr } = await svc.auth.admin.inviteUserByEmail(email);
    if (invErr || !inv?.user) {
      redirect(`/team?error=${encodeURIComponent(invErr?.message ?? "Could not invite")}`);
    }
    target = inv.user;
  }

  const { error } = await svc
    .from("workspace_members")
    .upsert({ workspace_id: ws.id, user_id: target.id, role }, { onConflict: "workspace_id,user_id" });
  if (error) redirect(`/team?error=${encodeURIComponent(error.message)}`);

  redirect(`/team?invited=${encodeURIComponent(email)}`);
}
