"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getMyRole, canManageKeys } from "@/lib/workspace";
import { createClient } from "@/lib/supabase/server";
import { serviceClient } from "@/lib/supabase/service";
import { verifierClient } from "@/lib/supabase/verifier";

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

/**
 * Admin: choose whether a specific team member receives a notification kind.
 * Same table as the personal toggle, but owner/admin can set it for anyone —
 * the daily-report and incident senders already read whoever is flagged here.
 */
export async function setWorkspaceRecipient(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  // Enforcement, not just a hidden control: only owner/admin manage recipients.
  if (!canManageKeys(await getMyRole(ws.id))) return;

  const kind = String(formData.get("kind") ?? "") as Kind;
  if (!KINDS.includes(kind)) return;
  const userId = String(formData.get("user_id") ?? "");
  const enabled = String(formData.get("enabled") ?? "") === "true";
  if (!userId) return;

  const svc = serviceClient();
  // The user_id must actually belong to this workspace — never let a form field
  // subscribe an arbitrary account.
  const member = await svc
    .from("workspace_members")
    .select("user_id")
    .eq("workspace_id", ws.id)
    .eq("user_id", userId)
    .maybeSingle();
  if (!member.data) return;

  await svc.from("notification_prefs").upsert(
    {
      workspace_id: ws.id,
      user_id: userId,
      [kind]: enabled,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "workspace_id,user_id" },
  );

  revalidatePath("/settings");
}

const MIN_PASSWORD = 8;

export type PasswordState = { error?: string };

/**
 * Change the caller's own password, proving they know the current one first.
 *
 * Supabase's updateUser() will change a password from nothing but a valid
 * session — so without this check, anyone who reaches an unlocked laptop or
 * lifts a session cookie owns the account permanently, and the real owner is
 * locked out of their own money data. Requiring the current password is what
 * makes a stolen session a temporary problem instead of a permanent one.
 *
 * Always the caller's own account: there is no user id in the form, because a
 * form field is caller-controlled and this must never become a way to set
 * someone else's password.
 *
 * Failures come back to the form rather than through the URL: the form is a
 * modal, so a redirected banner renders behind its own overlay where nobody can
 * read it, and a password has no business in a query string regardless.
 */
export async function changePassword(_prev: PasswordState, formData: FormData): Promise<PasswordState> {
  const user = await getUser();
  if (!user?.email) redirect("/login");

  const current = String(formData.get("current_password") ?? "");
  const next = String(formData.get("new_password") ?? "");
  const confirm = String(formData.get("confirm_password") ?? "");

  if (!current || !next) return { error: "Fill in every field to change your password." };
  if (next !== confirm) return { error: "The new passwords don't match." };
  if (next.length < MIN_PASSWORD) return { error: `Your new password must be at least ${MIN_PASSWORD} characters.` };
  if (next === current) return { error: "Your new password must be different from your current one." };

  // Verified on a throwaway client: signing in on the request's own client would
  // rotate the caller's session just to answer a yes/no question.
  const { error: wrongPassword } = await verifierClient().auth.signInWithPassword({
    email: user.email,
    password: current,
  });
  // Deliberately not "that password belongs to another account" or similar — the
  // only safe answer to a failed credential check is that it failed.
  if (wrongPassword) return { error: "Your current password is incorrect." };

  const supabase = createClient();
  const { error } = await supabase.auth.updateUser({ password: next });
  // Supabase's own message (length, leaked-password rejection) is more useful
  // than anything generic, and it describes the new password without echoing it.
  if (error) return { error: error.message };

  // A password change is how someone takes their account back, so it has to end
  // the sessions they're taking it back from. "others" spares this device, so
  // the person doing it isn't logged out of the page they're standing on.
  await supabase.auth.signOut({ scope: "others" });

  revalidatePath("/settings");
  redirect("/settings?passwordchanged=1");
}
