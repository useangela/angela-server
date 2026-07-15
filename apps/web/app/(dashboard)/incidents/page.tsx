import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import type { Incident } from "@/lib/db";
import IncidentTable from "../_components/IncidentTable";
import IncidentFilters from "../_components/IncidentFilters";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 25;

interface SP {
  type?: string;
  severity?: string;
  status?: string;
  disposition?: string;
  q?: string;
  page?: string;
}

export default async function IncidentsPage({ searchParams }: { searchParams: SP }) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);

  const page = Math.max(1, parseInt(searchParams.page ?? "1", 10) || 1);
  const from = (page - 1) * PAGE_SIZE;

  // Server-side filter + paginate: only a page of rows leaves the DB.
  let query = supabase
    .from("incidents")
    .select("*", { count: "exact" })
    .eq("workspace_id", ws.id)
    .eq("environment", environment);
  if (searchParams.type) query = query.eq("type", searchParams.type);
  if (searchParams.severity) query = query.eq("severity", searchParams.severity);
  if (searchParams.status) query = query.eq("status", searchParams.status);
  if (searchParams.disposition) query = query.eq("disposition", searchParams.disposition);
  if (searchParams.q) query = query.ilike("subject_external_id", `%${searchParams.q}%`);
  query = query.order("created_at", { ascending: false }).range(from, from + PAGE_SIZE - 1);

  const { data, count } = await query;
  const rows = (data ?? []) as Incident[];
  const total = count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const filtered = Boolean(
    searchParams.type || searchParams.severity || searchParams.status || searchParams.disposition || searchParams.q,
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Incidents</h1>
          <div className="sub">{total} total · expand a row for evidence</div>
        </div>
      </div>
      <IncidentFilters page={page} pages={pages} />
      <IncidentTable rows={rows} showDisposition filtered={filtered} />
    </>
  );
}
