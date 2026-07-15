import type { User } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { createClient } from "@/lib/supabase/server";

export const ACTIVE_WS_COOKIE = "active_ws";
export const ACTIVE_ENV_COOKIE = "active_env";

export interface Workspace {
  id: string;
  name: string;
  onboarding_status: "created" | "stripe_connected" | "active";
  stripe_account_id: string | null;
}

export interface WorkspaceEnvironment {
  id: string;
  slug: string;
  name: string;
  is_default: boolean;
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

// Environments defined for a workspace (RLS-scoped). Seeded with test + production.
export async function getEnvironments(workspaceId: string): Promise<WorkspaceEnvironment[]> {
  const supabase = createClient();
  const { data } = await supabase
    .from("workspace_environments")
    .select("id,slug,name,is_default")
    .eq("workspace_id", workspaceId)
    .order("slug");
  return (data ?? []) as WorkspaceEnvironment[];
}

/**
 * The active environment slug for a workspace: the switcher cookie if it names a
 * real environment of THIS workspace, else the workspace default, else "test".
 * Validating against the workspace's own list stops a stale cookie from leaking
 * one workspace's environment into another.
 */
export async function getActiveEnvironment(workspaceId: string): Promise<string> {
  const envs = await getEnvironments(workspaceId);
  const slug = cookies().get(ACTIVE_ENV_COOKIE)?.value;
  if (slug && envs.some((e) => e.slug === slug)) return slug;
  return envs.find((e) => e.is_default)?.slug ?? envs[0]?.slug ?? "test";
}
