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

export type MembershipRole = "owner" | "admin" | "member" | "viewer";

/** The caller's role in a workspace. Capabilities derive from it. */
export async function getMyRole(workspaceId: string): Promise<MembershipRole | null> {
  const user = await getUser();
  if (!user) return null;
  const supabase = createClient();
  const { data } = await supabase
    .from("workspace_members")
    .select("role")
    .eq("workspace_id", workspaceId)
    .eq("user_id", user.id)
    .maybeSingle();
  return ((data?.role as MembershipRole) ?? null);
}

export const canManageKeys = (r: MembershipRole | null) => r === "owner" || r === "admin";
export const canDispose = (r: MembershipRole | null) => r === "owner" || r === "admin" || r === "member";
export const canDeleteWorkspace = (r: MembershipRole | null) => r === "owner";

/**
 * Environments a member may actually see. An empty member_environments allowlist
 * means all environments; otherwise only the listed ones. This mirrors the
 * auth_can_env() RLS policy — the DB is the enforcement, this just keeps the UI
 * from offering an environment that would come back empty.
 */
export async function getEnvironments(workspaceId: string): Promise<WorkspaceEnvironment[]> {
  const supabase = createClient();
  const user = await getUser();
  const [allRes, allowRes] = await Promise.all([
    supabase.from("workspace_environments").select("id,slug,name,is_default").eq("workspace_id", workspaceId).order("slug"),
    user
      ? supabase.from("member_environments").select("env_slug").eq("workspace_id", workspaceId).eq("user_id", user.id)
      : Promise.resolve({ data: [] as { env_slug: string }[] }),
  ]);
  const envs = (allRes.data ?? []) as WorkspaceEnvironment[];
  const allow = ((allowRes.data ?? []) as { env_slug: string }[]).map((r) => r.env_slug);
  return allow.length === 0 ? envs : envs.filter((e) => allow.includes(e.slug));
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
