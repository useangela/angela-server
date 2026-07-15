"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getUser, getActiveWorkspace } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";
import { generateApiKey } from "@/lib/keys";

export async function createApiKey(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");

  const name = String(formData.get("name") ?? "").trim() || "default";
  const environment = String(formData.get("environment") ?? "test") === "live" ? "live" : "test";
  const kind = String(formData.get("kind") ?? "secret") === "publishable" ? "publishable" : "secret";
  const { key, prefix, hash, masked } = generateApiKey(environment, kind);

  const svc = serviceClient();
  const { error } = await svc.from("api_keys").insert({
    workspace_id: ws.id,
    environment,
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
  redirect("/developers?created=1");
}

export async function revokeApiKey(formData: FormData) {
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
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
