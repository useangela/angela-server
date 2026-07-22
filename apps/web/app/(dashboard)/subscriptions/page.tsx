import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import { multi } from "@/lib/filters";
import type { Subscription } from "@/lib/db";
import SubscriptionFilters from "../_components/SubscriptionFilters";
import SubscriptionsTable, { type SubscriptionRow } from "../_components/SubscriptionsTable";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 25;

/** Live enough to owe money. A canceled or paused subscription owes nothing, and
 *  a trial hasn't promised a charge yet — same rule the engine reconciles by. */
const OWING = ["active", "past_due"];

export default async function SubscriptionsPage({
  searchParams,
}: {
  searchParams: { status?: string; q?: string; interval?: string; due?: string; page?: string };
}) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);

  const page = Math.max(1, parseInt(searchParams.page ?? "1", 10) || 1);
  const from = (page - 1) * PAGE_SIZE;
  const nowIso = new Date().toISOString();

  let query = supabase
    .from("subscriptions")
    .select("*", { count: "exact" })
    .eq("workspace_id", ws.id)
    .eq("environment", environment);

  const statuses_ = multi(searchParams.status);
  const intervals_ = multi(searchParams.interval);
  if (statuses_.length) query = query.in("status", statuses_);
  if (intervals_.length) query = query.in("interval", intervals_);
  if (searchParams.q) query = query.ilike("external_id", `%${searchParams.q}%`);
  // "Due" has to be part of the query, not a filter applied to the page: filtering
  // after range() would page over the unfiltered set and drop matches off the end.
  if (searchParams.due === "1") {
    query = query.in("status", OWING).not("current_period_end", "is", null).lt("current_period_end", nowIso);
  }

  query = query
    .order("current_period_end", { ascending: false, nullsFirst: false })
    .range(from, from + PAGE_SIZE - 1);

  // Options are built from the values that actually exist, so the selects never
  // offer a choice that returns nothing.
  const facets = supabase
    .from("subscriptions")
    .select("status, interval")
    .eq("workspace_id", ws.id)
    .eq("environment", environment);

  // Counted across the whole workspace, not the current page: a headline derived
  // from 25 visible rows would understate the money at stake on every page but
  // the first, and read as fact.
  const dueCount = supabase
    .from("subscriptions")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", ws.id)
    .eq("environment", environment)
    .in("status", OWING)
    .not("current_period_end", "is", null)
    .lt("current_period_end", nowIso);

  const [{ data, count }, { data: facetRows }, { count: dueTotal }] = await Promise.all([query, facets, dueCount]);

  const rows = (data ?? []) as Subscription[];
  const total = count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const filtered = Boolean(searchParams.status || searchParams.q || searchParams.interval || searchParams.due);

  const statuses = [...new Set((facetRows ?? []).map((r: { status: string }) => r.status).filter(Boolean))].sort();
  const intervals = [...new Set((facetRows ?? []).map((r: { interval: string | null }) => r.interval).filter(Boolean) as string[])].sort();

  const now = Date.now();
  const withOverdue: SubscriptionRow[] = rows.map((s) => ({
    ...s,
    overdue:
      OWING.includes(s.status) &&
      s.current_period_end != null &&
      new Date(s.current_period_end).getTime() < now,
  }));

  const due = dueTotal ?? 0;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Subscriptions</h1>
          <div className="sub">
            {total} subscription{total === 1 ? "" : "s"}
            {due > 0 && ` — ${due} past due with no charge`}
          </div>
        </div>
      </div>

      <SubscriptionFilters page={page} pages={pages} statuses={statuses} intervals={intervals} />
      <SubscriptionsTable rows={withOverdue} filtered={filtered} />
    </>
  );
}
