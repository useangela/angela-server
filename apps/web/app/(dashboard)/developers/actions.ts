"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace, getMyRole, canManageKeys } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";
import { generateApiKey } from "@/lib/keys";

export async function createApiKey(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");

  // Server-side gate: hiding the form is a hint, this is the enforcement.
  if (!canManageKeys(await getMyRole(ws.id))) {
    redirect(`/developers?error=${encodeURIComponent("You don't have permission to create API keys.")}`);
  }

  const name = String(formData.get("name") ?? "").trim() || "default";
  const kind = String(formData.get("kind") ?? "secret") === "publishable" ? "publishable" : "secret";
  // Keys are env-agnostic now — the environment is a per-event tag the SDK sends,
  // not a property of the key. The key string still carries a fixed-length mode
  // for the 18-char prefix lookup; "live" since it no longer maps to an env.
  const { key, prefix, hash, masked } = generateApiKey("live", kind);

  const svc = serviceClient();
  const { error } = await svc.from("api_keys").insert({
    workspace_id: ws.id,
    environment: "live",
    kind,
    name,
    key_prefix: prefix,
    key_hash: hash,
    masked_display: masked,
    created_by: user.id,
  });
  if (error) redirect(`/developers?error=${encodeURIComponent(error.message)}`);

  // Show-once: stash plaintext in a short-lived httpOnly cookie, revealed once then dismissed.
  cookies().set("fi_new_key", key, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 600 });
  // Unique per creation so the modal's "close on success" fires every time, not
  // just the first (a static ?created=1 never changes, so it wouldn't re-trigger).
  redirect(`/developers?created=${Date.now()}`);
}

export async function revokeApiKey(formData: FormData) {
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  if (!canManageKeys(await getMyRole(ws.id))) {
    redirect(`/developers?error=${encodeURIComponent("You don't have permission to revoke API keys.")}`);
  }
  const id = String(formData.get("id") ?? "");
  const svc = serviceClient();
  await svc
    .from("api_keys")
    .update({ status: "revoked", revoked_at: new Date().toISOString() })
    .eq("id", id)
    .eq("workspace_id", ws.id);
  redirect("/developers");
}

export async function dismissNewKey() {
  cookies().delete("fi_new_key");
  redirect("/developers");
}
