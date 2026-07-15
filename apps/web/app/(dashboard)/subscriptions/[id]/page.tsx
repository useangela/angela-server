import Link from "next/link";
import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import type { Subscription, FinancialEvent, Incident } from "@/lib/db";
import { fmtAmount, fmtDate, TYPE_LABEL } from "@/lib/format";
import EventsTable from "../../_components/EventsTable";

export const dynamic = "force-dynamic";

export default async function SubscriptionDetail({ params }: { params: { id: string } }) {
  const externalId = decodeURIComponent(params.id);
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);

  const { data: subRow } = await supabase
    .from("subscriptions")
    .select("*")
    .eq("workspace_id", ws.id)
    .eq("environment", environment)
    .eq("external_id", externalId)
    .maybeSingle();
  if (!subRow) notFound();
  const sub = subRow as Subscription;

  // Every charge that belongs to this subscription, plus any incident raised
  // against the subscription itself (e.g. a cycle that never billed).
  const [{ data: evRows }, { data: incRows }] = await Promise.all([
    supabase
      .from("financial_events")
      .select("*")
      .eq("workspace_id", ws.id)
      .eq("environment", environment)
      .eq("subscription_id", externalId)
      .order("occurred_at", { ascending: false }),
    supabase
      .from("incidents")
      .select("*")
      .eq("workspace_id", ws.id)
      .eq("environment", environment)
      .eq("subject_external_id", externalId)
      .order("created_at", { ascending: false }),
  ]);
  const events = (evRows ?? []) as FinancialEvent[];
  const incidents = (incRows ?? []) as Incident[];

  const collected = events
    .filter((e) => e.event_type === "payment" && e.status === "succeeded")
    .reduce((n, e) => n + e.amount_minor, 0);

  return (
    <>
      <div className="page-head">
        <div>
          <div className="small muted" style={{ marginBottom: 6 }}>
            <Link href="/subscriptions">← Subscriptions</Link>
          </div>
          <h1>{sub.external_id}</h1>
          <div className="sub">
            {fmtAmount(sub.amount_minor, sub.currency)}
            {sub.interval ? ` / ${sub.interval}` : ""} · {sub.status.replace(/_/g, " ")}
          </div>
        </div>
      </div>

      {incidents.length > 0 && (
        <div className="error" style={{ marginBottom: 16 }}>
          <b>{incidents.length} incident{incidents.length === 1 ? "" : "s"} on this subscription.</b>{" "}
          {incidents.map((i) => (i.evidence?.message as string) ?? TYPE_LABEL[i.type] ?? i.type).join(" ")}
        </div>
      )}

      <div className="section-title">Billing</div>
      <div className="rows">
        <div className="row"><span className="label">Status</span><span style={{ textTransform: "capitalize" }}>{sub.status.replace(/_/g, " ")}</span></div>
        <div className="row"><span className="label">Amount</span><span>{fmtAmount(sub.amount_minor, sub.currency)}{sub.interval ? ` / ${sub.interval}` : ""}</span></div>
        <div className="row"><span className="label">Current period</span><span className="mono small">{fmtDate(sub.current_period_start)} → {fmtDate(sub.current_period_end)}</span></div>
        <div className="row"><span className="label">Collected to date</span><span>{fmtAmount(collected, sub.currency)} across {events.length} charge{events.length === 1 ? "" : "s"}</span></div>
      </div>

      <div className="section-title">Transactions ({events.length})</div>
      {/* Same rows as Events, so it reuses EventsTable: one clickable-row behaviour
          to maintain, and a charge here opens the same flow graph it does there. */}
      <EventsTable rows={events} emptyText="No charges recorded against this subscription yet." />
    </>
  );
}
