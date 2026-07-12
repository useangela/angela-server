import type { User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";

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
