import { serviceClient } from "@/lib/supabase/service";
import { multi } from "@/lib/filters";
import type { Incident, ReconciliationRun } from "@/lib/db";

// Cross-tenant oversight queries for the operator superdashboard. Everything here
// runs through serviceClient() (RLS bypassed) — so this module is ONLY ever
// imported by pages behind requireStaff(). It never filters by workspace_id
// (that's the point); it groups by it.
//
// ponytail: aggregates are computed in JS over a few bulk selects, not SQL
// GROUP BY. Fine at MVP customer/event volume; the ceiling is a full scan of
// financial_events. Move the hot ones to a Postgres view/RPC when volume grows.

type Sev = "critical" | "high" | "medium" | "low";
const SEVS: Sev[] = ["critical", "high", "medium", "low"];

export interface SevCounts { critical: number; high: number; medium: number; low: number; total: number }

export interface CustomerSummary {
  id: string;
  name: string;
  onboardingStatus: string;
  createdAt: string;
  ownerEmail: string | null;
  seats: number;
  openIncidents: SevCounts;
  lastReconcileAt: string | null;
  lastReconcileFailed: boolean;
  lastEventAt: string | null;
  liveKey: boolean;              // an active secret key exists = production integration live
  keyLastUsedAt: string | null;
}

const zero = (): SevCounts => ({ critical: 0, high: 0, medium: 0, low: 0, total: 0 });
const maxIso = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b);

// Env scope: a slug ("production"/"test") narrows the env-bearing tables; null = all.
// The default is production — test activity is integration noise for real oversight.
// reconciliation_runs has no environment column, so run-health stays workspace-level.
/* eslint-disable @typescript-eslint/no-explicit-any */
const withEnv = <T>(q: T, envs: string[]): T => (envs.length ? (q as any).in("environment", envs) : q);

/** One summary row per customer workspace. A handful of bulk selects, aggregated
 *  in JS keyed by workspace_id — no N+1. */
export async function getCustomers(env: string[]): Promise<CustomerSummary[]> {
  const svc = serviceClient();
  const [ws, inc, runs, fe, keys, members, users] = await Promise.all([
    svc.from("workspaces").select("id,name,onboarding_status,owner_user_id,created_at"),
    withEnv(svc.from("incidents").select("workspace_id,severity").in("status", ["open", "reopened"]), env),
    svc.from("reconciliation_runs").select("workspace_id,status,started_at"),
    withEnv(svc.from("financial_events").select("workspace_id,occurred_at"), env),
    svc.from("api_keys").select("workspace_id,kind,status,last_used_at"),
    svc.from("workspace_members").select("workspace_id"),
    svc.auth.admin.listUsers({ page: 1, perPage: 1000 }),
  ]);

  const emailById = new Map<string, string>();
  for (const u of users.data?.users ?? []) if (u.email) emailById.set(u.id, u.email);

  const openBy = new Map<string, SevCounts>();
  for (const r of (inc.data ?? []) as { workspace_id: string; severity: Sev }[]) {
    const c = openBy.get(r.workspace_id) ?? zero();
    if (SEVS.includes(r.severity)) c[r.severity]++;
    c.total++;
    openBy.set(r.workspace_id, c);
  }

  // Latest run per workspace: max started_at, and whether THAT run failed.
  const latestRun = new Map<string, { at: string; status: string }>();
  for (const r of (runs.data ?? []) as { workspace_id: string; status: string; started_at: string }[]) {
    const cur = latestRun.get(r.workspace_id);
    if (!cur || r.started_at > cur.at) latestRun.set(r.workspace_id, { at: r.started_at, status: r.status });
  }

  const lastEvent = new Map<string, string | null>();
  for (const r of (fe.data ?? []) as { workspace_id: string; occurred_at: string }[]) {
    lastEvent.set(r.workspace_id, maxIso(lastEvent.get(r.workspace_id) ?? null, r.occurred_at));
  }

  const keyInfo = new Map<string, { live: boolean; lastUsed: string | null }>();
  for (const k of (keys.data ?? []) as { workspace_id: string; kind: string; status: string; last_used_at: string | null }[]) {
    const cur = keyInfo.get(k.workspace_id) ?? { live: false, lastUsed: null };
    if (k.kind === "secret" && k.status === "active") cur.live = true;
    cur.lastUsed = maxIso(cur.lastUsed, k.last_used_at ?? null);
    keyInfo.set(k.workspace_id, cur);
  }

  const seats = new Map<string, number>();
  for (const m of (members.data ?? []) as { workspace_id: string }[]) {
    seats.set(m.workspace_id, (seats.get(m.workspace_id) ?? 0) + 1);
  }

  return ((ws.data ?? []) as {
    id: string; name: string; onboarding_status: string; owner_user_id: string | null; created_at: string;
  }[]).map((w) => {
    const run = latestRun.get(w.id);
    const ki = keyInfo.get(w.id) ?? { live: false, lastUsed: null };
    return {
      id: w.id,
      name: w.name,
      onboardingStatus: w.onboarding_status,
      createdAt: w.created_at,
      ownerEmail: w.owner_user_id ? emailById.get(w.owner_user_id) ?? null : null,
      seats: seats.get(w.id) ?? 0,
      openIncidents: openBy.get(w.id) ?? zero(),
      lastReconcileAt: run?.at ?? null,
      lastReconcileFailed: run?.status === "failed",
      lastEventAt: lastEvent.get(w.id) ?? null,
      liveKey: ki.live,
      keyLastUsedAt: ki.lastUsed,
    };
  });
}

export interface Overview {
  totalCustomers: number;
  byStage: { created: number; stripe_connected: number; active: number };
  openBySeverity: SevCounts;
  moneyAtRisk: { currency: string; minor: number }[];  // per currency — no FX in schema
  staleReconcile: number;   // customers whose last reconcile is old or failed
  quiet: number;            // customers with no event in 7 days
}

const STALE_MS = 3 * 60 * 60 * 1000;   // last reconcile older than 3h = worth a look
const QUIET_MS = 7 * 24 * 60 * 60 * 1000;

/** Aggregate KPIs. Reuses getCustomers() for the per-customer roll-ups, plus one
 *  join query for money-at-risk (open incidents -> their financial event). */
export async function getOverview(now: number, env: string[]): Promise<{ overview: Overview; customers: CustomerSummary[] }> {
  const customers = await getCustomers(env);
  const svc = serviceClient();

  // Money at risk = value of the events under still-open incidents, per currency.
  const openInc = await withEnv(
    svc.from("incidents").select("financial_event_id").in("status", ["open", "reopened"]).not("financial_event_id", "is", null),
    env,
  );
  const eventIds = [...new Set(((openInc.data ?? []) as { financial_event_id: string }[]).map((r) => r.financial_event_id))];
  const byCurrency = new Map<string, number>();
  if (eventIds.length > 0) {
    const events = await svc.from("financial_events").select("amount_minor,currency").in("id", eventIds);
    for (const e of (events.data ?? []) as { amount_minor: number; currency: string }[]) {
      byCurrency.set(e.currency, (byCurrency.get(e.currency) ?? 0) + e.amount_minor);
    }
  }

  const byStage = { created: 0, stripe_connected: 0, active: 0 };
  const openBySeverity = zero();
  let staleReconcile = 0;
  let quiet = 0;
  for (const c of customers) {
    if (c.onboardingStatus in byStage) byStage[c.onboardingStatus as keyof typeof byStage]++;
    for (const s of SEVS) openBySeverity[s] += c.openIncidents[s];
    openBySeverity.total += c.openIncidents.total;
    if (c.lastReconcileFailed || !c.lastReconcileAt || now - new Date(c.lastReconcileAt).getTime() > STALE_MS) staleReconcile++;
    // Only count "quiet" for customers that ever sent an event (active integrations).
    if (c.lastEventAt && now - new Date(c.lastEventAt).getTime() > QUIET_MS) quiet++;
  }

  return {
    overview: {
      totalCustomers: customers.length,
      byStage,
      openBySeverity,
      moneyAtRisk: [...byCurrency.entries()].map(([currency, minor]) => ({ currency, minor })).sort((a, b) => b.minor - a.minor),
      staleReconcile,
      quiet,
    },
    customers,
  };
}

export interface CustomerDetail {
  id: string;
  name: string;
  onboardingStatus: string;
  createdAt: string;
  stripeAccountId: string | null;
  ownerEmail: string | null;
  members: { email: string; role: string }[];
  openIncidents: Incident[];
  runs: ReconciliationRun[];
  unmatched: { count: number; byCurrency: { currency: string; minor: number }[] };
  pastDueSubs: { external_id: string; amount_minor: number; currency: string; current_period_end: string | null }[];
  liveKey: boolean;
  keyCount: number;
  keyLastUsedAt: string | null;
}

/** One customer's full health. Single workspace → every query is workspace-filtered
 *  and cheap; no JS full scans here. Returns null if the workspace doesn't exist. */
export async function getCustomerDetail(id: string, env: string[]): Promise<CustomerDetail | null> {
  const svc = serviceClient();
  const wsRes = await svc
    .from("workspaces")
    .select("id,name,onboarding_status,created_at,owner_user_id,stripe_account_id")
    .eq("id", id)
    .maybeSingle();
  const ws = wsRes.data as
    | { id: string; name: string; onboarding_status: string; created_at: string; owner_user_id: string | null; stripe_account_id: string | null }
    | null;
  if (!ws) return null;

  const [members, inc, runs, unmatchedRows, subs, keys, users] = await Promise.all([
    svc.from("workspace_members").select("user_id,role").eq("workspace_id", id),
    withEnv(svc.from("incidents").select("*").eq("workspace_id", id).in("status", ["open", "reopened"]).order("created_at", { ascending: false }).limit(50), env),
    svc.from("reconciliation_runs").select("*").eq("workspace_id", id).order("started_at", { ascending: false }).limit(10),
    withEnv(svc.from("financial_events").select("amount_minor,currency").eq("workspace_id", id).is("reconciled_at", null), env),
    withEnv(svc.from("subscriptions").select("external_id,amount_minor,currency,current_period_end").eq("workspace_id", id).eq("status", "past_due"), env),
    svc.from("api_keys").select("kind,status,last_used_at").eq("workspace_id", id),
    svc.auth.admin.listUsers({ page: 1, perPage: 1000 }),
  ]);

  const emailById = new Map<string, string>();
  for (const u of users.data?.users ?? []) if (u.email) emailById.set(u.id, u.email);

  const unmatchedByCurrency = new Map<string, number>();
  for (const e of (unmatchedRows.data ?? []) as { amount_minor: number; currency: string }[]) {
    unmatchedByCurrency.set(e.currency, (unmatchedByCurrency.get(e.currency) ?? 0) + e.amount_minor);
  }

  let liveKey = false;
  let keyLastUsedAt: string | null = null;
  for (const k of (keys.data ?? []) as { kind: string; status: string; last_used_at: string | null }[]) {
    if (k.kind === "secret" && k.status === "active") liveKey = true;
    keyLastUsedAt = maxIso(keyLastUsedAt, k.last_used_at ?? null);
  }

  return {
    id: ws.id,
    name: ws.name,
    onboardingStatus: ws.onboarding_status,
    createdAt: ws.created_at,
    stripeAccountId: ws.stripe_account_id,
    ownerEmail: ws.owner_user_id ? emailById.get(ws.owner_user_id) ?? null : null,
    members: ((members.data ?? []) as { user_id: string; role: string }[]).map((m) => ({
      email: emailById.get(m.user_id) ?? m.user_id,
      role: m.role,
    })),
    openIncidents: (inc.data ?? []) as Incident[],
    runs: (runs.data ?? []) as ReconciliationRun[],
    unmatched: {
      count: unmatchedRows.data?.length ?? 0,
      byCurrency: [...unmatchedByCurrency.entries()].map(([currency, minor]) => ({ currency, minor })),
    },
    pastDueSubs: (subs.data ?? []) as CustomerDetail["pastDueSubs"],
    liveKey,
    keyCount: keys.data?.length ?? 0,
    keyLastUsedAt,
  };
}

/** Parse the ?env= scope param into a list of environment slugs (comma-separated,
 *  multi-select). Empty → no filter (environments are free-form, so we can't
 *  assume a "production" exists). */
export function envFilter(env: string | undefined): string[] {
  return multi(env);
}

/** Distinct environment slugs across every workspace, for the operator's scope
 *  picker. Cross-tenant, service-role — admin surface only. */
export async function listEnvironments(): Promise<string[]> {
  const svc = serviceClient();
  const res = await svc.from("workspace_environments").select("slug");
  const slugs = new Set(((res.data ?? []) as { slug: string }[]).map((r) => r.slug));
  return [...slugs].sort();
}
