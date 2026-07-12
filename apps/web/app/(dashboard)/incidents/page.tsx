import { createClient } from "@/lib/supabase/server";
import type { Incident } from "@/lib/db";
import IncidentTable from "../_components/IncidentTable";

export const dynamic = "force-dynamic";

export default async function IncidentsPage() {
  const supabase = createClient();
  const { data } = await supabase.from("incidents").select("*").order("created_at", { ascending: false });
  const rows = (data ?? []) as Incident[];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Incidents</h1>
          <div className="sub">{rows.length} total · expand a row for evidence</div>
        </div>
      </div>
      <IncidentTable rows={rows} />
    </>
  );
}
