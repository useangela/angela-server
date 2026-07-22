import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import { multi } from "@/lib/filters";
import type { FinancialEvent } from "@/lib/db";
import EventsTable from "../_components/EventsTable";
import EventsFilters from "../_components/EventsFilters";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 25;

interface SP {
  type?: string;
  status?: string;
  rec?: string;
  q?: string;
  page?: string;
}

export default async function EventsPage({ searchParams }: { searchParams: SP }) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);

  const page = Math.max(1, parseInt(searchParams.page ?? "1", 10) || 1);
  const from = (page - 1) * PAGE_SIZE;

  // Server-side filter + paginate: only a page of rows leaves the DB.
  let query = supabase
    .from("financial_events")
    .select("*", { count: "exact" })
    .eq("workspace_id", ws.id)
    .eq("environment", environment);
  const types = multi(searchParams.type);
  const statuses_ = multi(searchParams.status);
  if (types.length) query = query.in("event_type", types);
  if (statuses_.length) query = query.in("status", statuses_);
  if (searchParams.rec === "matched") query = query.not("reconciled_at", "is", null);
  if (searchParams.rec === "pending") query = query.is("reconciled_at", null);
  if (searchParams.q) query = query.ilike("external_id", `%${searchParams.q}%`);
  query = query.order("occurred_at", { ascending: false }).range(from, from + PAGE_SIZE - 1);

  // Only offer statuses that actually exist in this environment.
  const { data: stRows } = await supabase
    .from("financial_events")
    .select("status")
    .eq("workspace_id", ws.id)
    .eq("environment", environment)
    .limit(1000);
  const statuses = Array.from(new Set(((stRows ?? []) as { status: string }[]).map((r) => r.status))).sort();

  const { data, count } = await query;
  const rows = (data ?? []) as FinancialEvent[];
  const total = count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const filtered = Boolean(searchParams.type || searchParams.status || searchParams.rec || searchParams.q);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Processor events</h1>
          <div className="sub">{total} event{total === 1 ? "" : "s"} — click a row to trace the transaction</div>
        </div>
      </div>
      <EventsFilters page={page} pages={pages} statuses={statuses} />
      <EventsTable rows={rows} filtered={filtered} />
    </>
  );
}
