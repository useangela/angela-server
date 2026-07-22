import { requireStaff } from "@/lib/admin";
import { getCustomers, envFilter, listEnvironments, type CustomerSummary } from "@/lib/oversight";
import { multi } from "@/lib/filters";
import CustomerFilters from "../_components/CustomerFilters";
import CustomerTable from "../_components/CustomerTable";
import EnvScope from "../_components/EnvScope";

export const dynamic = "force-dynamic";

const risk = (c: CustomerSummary) => c.openIncidents.critical * 3 + c.openIncidents.high;
const ms = (iso: string | null) => (iso ? new Date(iso).getTime() : 0);

export default async function CustomersPage({
  searchParams,
}: {
  searchParams: { q?: string; status?: string; sort?: string; env?: string };
}) {
  await requireStaff();
  const now = Date.now();
  let rows = await getCustomers(envFilter(searchParams.env));
  const envs = await listEnvironments();

  const q = searchParams.q?.toLowerCase();
  if (q) rows = rows.filter((c) => c.name.toLowerCase().includes(q) || (c.ownerEmail ?? "").toLowerCase().includes(q));
  const stages = multi(searchParams.status);
  if (stages.length) rows = rows.filter((c) => stages.includes(c.onboardingStatus));

  const sort = searchParams.sort ?? "risk";
  rows = [...rows].sort((a, b) => {
    if (sort === "name") return a.name.localeCompare(b.name);
    if (sort === "events") return ms(b.lastEventAt) - ms(a.lastEventAt);           // most recent first
    if (sort === "reconcile") return ms(a.lastReconcileAt) - ms(b.lastReconcileAt); // stalest first
    return risk(b) - risk(a) || b.openIncidents.total - a.openIncidents.total;      // riskiest first
  });

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Customers</h1>
          <div className="sub">{rows.length} workspace{rows.length === 1 ? "" : "s"}</div>
        </div>
        <EnvScope envs={envs} />
      </div>
      <CustomerFilters />
      <CustomerTable rows={rows} now={now} />
    </>
  );
}
