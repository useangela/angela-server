"use server";

import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getMyRole } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { serviceClient } from "@/lib/supabase/service";

const ROLES = ["owner", "admin", "member", "viewer"] as const;
type Role = (typeof ROLES)[number];

/** Owner/admin gate. Returns the caller's role; redirects if they lack it. */
async function requireManager(): Promise<{ wsId: string; userId: string; role: Role }> {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  const role = (await getMyRole(ws.id)) as Role | null;
  if (role !== "owner" && role !== "admin") {
    redirect("/team?error=Only+owners+or+admins+can+manage+users");
  }
  return { wsId: ws.id, userId: user.id, role };
}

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

  // This upsert would otherwise re-role an existing member — including demoting
  // an owner by "inviting" them as a member. Owners are immutable.
  const { data: existing } = await svc
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", ws.id)
    .eq("user_id", target.id)
    .maybeSingle();
  if (existing?.role === "owner") {
    redirect("/team?error=That+person+is+an+owner+—+their+role+cannot+be+changed");
  }

  const { error } = await svc
    .from("workspace_members")
    .upsert({ workspace_id: ws.id, user_id: target.id, role }, { onConflict: "workspace_id,user_id" });
  if (error) redirect(`/team?error=${encodeURIComponent(error.message)}`);

  redirect(`/team?invited=${encodeURIComponent(email)}`);
}

/**
 * Create a user outright (name + email + password) and add them to the workspace.
 * Owner/admin only, enforced here — the form being hidden is not the control.
 *
 * Note: an admin-chosen password means the admin knows the user's credential and
 * the address is never proven. The invite flow above is the safer default; this
 * exists for provisioning accounts directly. The password is never logged or
 * echoed back.
 */
export async function createUser(formData: FormData) {
  const { wsId } = await requireManager();

  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  const roleIn = String(formData.get("role") ?? "member");
  const role: Role = (ROLES as readonly string[]).includes(roleIn) ? (roleIn as Role) : "member";

  if (!email) redirect("/team?error=Enter+an+email");
  if (password.length < 8) redirect("/team?error=Password+must+be+at+least+8+characters");
  // There is exactly one owner per workspace, fixed at creation. Nobody can mint
  // another — a partial unique index (0014) enforces this even if this check is
  // bypassed.
  if (role === "owner") {
    redirect("/team?error=The+owner+is+set+when+the+workspace+is+created+and+cannot+be+assigned");
  }

  const svc = serviceClient();
  const { data: created, error } = await svc.auth.admin.createUser({
    email,
    password,
    email_confirm: true, // admin-provisioned: no confirmation round-trip
    user_metadata: name ? { name } : undefined,
  });
  if (error || !created?.user) {
    redirect(`/team?error=${encodeURIComponent(error?.message ?? "Could not create user")}`);
  }

  const { error: memErr } = await svc
    .from("workspace_members")
    .upsert({ workspace_id: wsId, user_id: created.user.id, role }, { onConflict: "workspace_id,user_id" });
  if (memErr) redirect(`/team?error=${encodeURIComponent(memErr.message)}`);

  redirect(`/team?created=${encodeURIComponent(email)}`);
}

/**
 * Change a member's role. Owner/admin only.
 *
 * Nobody can be promoted to owner (there is exactly one, fixed at creation —
 * 0014 enforces it in the DB), and an owner's own role can never be changed.
 */
export async function changeRole(formData: FormData) {
  const { wsId, userId, role: myRole } = await requireManager();
  const targetId = String(formData.get("user_id") ?? "");
  const roleIn = String(formData.get("role") ?? "");
  const next = (ROLES as readonly string[]).includes(roleIn) ? (roleIn as Role) : null;

  if (!targetId || !next) redirect("/team?error=Invalid+role+change");
  if (targetId === userId) redirect("/team?error=You+cannot+change+your+own+role");
  if (next === "owner") {
    redirect("/team?error=Nobody+can+be+promoted+to+owner+—+there+is+exactly+one+per+workspace");
  }

  const svc = serviceClient();
  const { data: target } = await svc
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", wsId)
    .eq("user_id", targetId)
    .maybeSingle();
  if (!target) redirect("/team?error=Not+a+member+of+this+workspace");

  // Owners are immutable.
  if (target.role === "owner") redirect("/team?error=An+owner's+role+cannot+be+changed");
  // An admin must not be able to re-role another admin.
  if (myRole !== "owner" && target.role === "admin") {
    redirect("/team?error=Only+an+owner+can+change+an+admin's+role");
  }
  if (target.role === next) redirect("/team");

  const { error } = await svc
    .from("workspace_members")
    .update({ role: next })
    .eq("workspace_id", wsId)
    .eq("user_id", targetId);
  if (error) redirect(`/team?error=${encodeURIComponent(error.message)}`);

  redirect("/team?rolechanged=1");
}

/**
 * Remove a member's access to this workspace. Owner/admin only.
 * Removes the membership, not the account — the person may belong to other
 * workspaces, and deleting their login is a different, larger hammer.
 */
export async function removeUser(formData: FormData) {
  const { wsId, userId, role: myRole } = await requireManager();
  const targetId = String(formData.get("user_id") ?? "");
  if (!targetId) redirect("/team?error=Missing+user");
  if (targetId === userId) redirect("/team?error=You+cannot+remove+yourself");

  const svc = serviceClient();
  const { data: target } = await svc
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", wsId)
    .eq("user_id", targetId)
    .maybeSingle();
  if (!target) redirect("/team?error=Not+a+member+of+this+workspace");

  // Owners are immutable: never removed, never re-roled — not even by another
  // owner. This is also what stops the workspace being stranded ownerless.
  if (target.role === "owner") {
    redirect("/team?error=Owners+cannot+be+removed");
  }
  // An admin must not be able to remove another admin.
  if (myRole !== "owner" && target.role === "admin") {
    redirect("/team?error=Only+an+owner+can+remove+an+admin");
  }

  await svc.from("member_environments").delete().eq("workspace_id", wsId).eq("user_id", targetId);
  const { error } = await svc.from("workspace_members").delete().eq("workspace_id", wsId).eq("user_id", targetId);
  if (error) redirect(`/team?error=${encodeURIComponent(error.message)}`);

  redirect("/team?removed=1");
}
