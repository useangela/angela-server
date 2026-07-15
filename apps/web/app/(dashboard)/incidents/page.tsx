import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import type { Incident } from "@/lib/db";
import IncidentTable from "../_components/IncidentTable";

export const dynamic = "force-dynamic";

export default async function IncidentsPage() {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);
  const { data } = await supabase
    .from("incidents")
    .select("*")
    .eq("workspace_id", ws.id)
    .eq("environment", environment)
    .order("created_at", { ascending: false });
  const rows = (data ?? []) as Incident[];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Incidents</h1>
          <div className="sub">{rows.length} total · expand a row for evidence</div>
        </div>
      </div>
      <IncidentTable rows={rows} showDisposition />
    </>
  );
}
