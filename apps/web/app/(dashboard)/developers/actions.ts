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
  const envSlug = String(formData.get("env_slug") ?? "test").trim() || "test";
  // The key STRING carries a fixed-length mode (test|live) so the 18-char prefix
  // lookup stays valid for any env name; env_slug is the workspace environment
  // the key writes into, and is what ingest stamps on every record.
  const mode = envSlug === "production" ? "live" : "test";
  const { key, prefix, hash, masked } = generateApiKey(mode, kind);

  const svc = serviceClient();
  const { error } = await svc.from("api_keys").insert({
    workspace_id: ws.id,
    environment: mode,
    env_slug: envSlug,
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
