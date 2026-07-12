import type { User } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { createClient } from "@/lib/supabase/server";

export const ACTIVE_WS_COOKIE = "active_ws";

export interface Workspace {
  id: string;
  name: string;
  onboarding_status: "created" | "stripe_connected" | "active";
  stripe_account_id: string | null;
}

export async function getUser(): Promise<User | null> {
  const supabase = createClient();
  const { data } = await supabase.auth.getUser();
  return data.user;
}

// RLS scopes this to the current user's memberships, so it returns their
// workspace (v1: one per merchant) or null.
export async function getWorkspace(): Promise<Workspace | null> {
  const supabase = createClient();
  const { data } = await supabase
    .from("workspaces")
    .select("id,name,onboarding_status,stripe_account_id")
    .limit(1)
    .maybeSingle();
  return (data as Workspace | null) ?? null;
}

// All workspaces the current user is a member of (RLS-scoped).
export async function getWorkspaces(): Promise<Workspace[]> {
  const supabase = createClient();
  const { data } = await supabase
    .from("workspaces")
    .select("id,name,onboarding_status,stripe_account_id")
    .order("name");
  return (data ?? []) as Workspace[];
}

// The active workspace = the one selected via the switcher cookie, else the first.
export async function getActiveWorkspace(): Promise<Workspace | null> {
  const list = await getWorkspaces();
  if (list.length === 0) return null;
  const id = cookies().get(ACTIVE_WS_COOKIE)?.value;
  return list.find((w) => w.id === id) ?? list[0]!;
}
