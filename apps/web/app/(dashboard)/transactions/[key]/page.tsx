import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import type { FinancialEvent, LedgerEntry, ClientEvent, Payout, Incident } from "@/lib/db";
import { fmtAmount, fmtDate, TYPE_LABEL } from "@/lib/format";
import TransactionGraph, { type FlowNode, type FlowEdge } from "../../_components/TransactionGraph";

export const dynamic = "force-dynamic";

export default async function TransactionPage({ params }: { params: { key: string } }) {
  const key = decodeURIComponent(params.key);
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);

  const [clientRes, feRes, leRes, poTraceRes] = await Promise.all([
    supabase.from("client_events").select("*").eq("workspace_id", ws.id).eq("environment", environment).eq("trace_id", key),
    supabase.from("financial_events").select("*").eq("workspace_id", ws.id).eq("environment", environment).or(`trace_id.eq.${key},external_id.eq.${key}`),
    supabase.from("ledger_entries").select("*").eq("workspace_id", ws.id).eq("environment", environment).or(`trace_id.eq.${key},external_ref.eq.${key}`),
    supabase.from("payouts").select("*").eq("workspace_id", ws.id).eq("environment", environment).eq("trace_id", key),
  ]);

  const clients = (clientRes.data ?? []) as ClientEvent[];
  const fes = (feRes.data ?? []) as FinancialEvent[];
  const les = (leRes.data ?? []) as LedgerEntry[];

  // Payouts: by trace, plus any linked by a transaction's payout_id.
  const payoutIds = Array.from(new Set(fes.map((f) => f.payout_id).filter(Boolean) as string[]));
  let payouts = (poTraceRes.data ?? []) as Payout[];
  if (payoutIds.length) {
    const extra = await supabase.from("payouts").select("*").eq("workspace_id", ws.id).eq("environment", environment).in("external_id", payoutIds);
    for (const p of (extra.data ?? []) as Payout[]) {
      if (!payouts.some((x) => x.id === p.id)) payouts.push(p);
    }
  }

  // Incidents (defects) touching this transaction's records.
  const feIds = fes.map((f) => f.id);
  const leIds = les.map((l) => l.id);
  const orParts = [`subject_external_id.eq.${key}`];
  if (feIds.length) orParts.push(`financial_event_id.in.(${feIds.join(",")})`);
  if (leIds.length) orParts.push(`ledger_entry_id.in.(${leIds.join(",")})`);
  const incRes = await supabase.from("incidents").select("*").eq("workspace_id", ws.id).or(orParts.join(","));
  const incidents = (incRes.data ?? []) as (Incident & { financial_event_id: string | null; ledger_entry_id: string | null })[];
  const feDefect = new Map<string, Incident>();
  const leDefect = new Map<string, Incident>();
  for (const inc of incidents) {
    if (inc.financial_event_id) feDefect.set(inc.financial_event_id, inc);
    if (inc.ledger_entry_id) leDefect.set(inc.ledger_entry_id, inc);
  }
  const defectOf = (inc?: Incident) =>
    inc ? { severity: inc.severity, label: TYPE_LABEL[inc.type] ?? inc.type } : undefined;

  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];

  const clientSorted = [...clients].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  clientSorted.forEach((c, i) => {
    nodes.push({ id: `c-${c.id}`, layer: 0, kind: "client", title: c.name.replace(/_/g, " "), subtitle: c.reference ?? undefined, meta: fmtDate(c.occurred_at), ts: c.occurred_at });
    if (i > 0) edges.push({ from: `c-${clientSorted[i - 1]!.id}`, to: `c-${c.id}` });
  });

  const feSorted = [...fes].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  feSorted.forEach((f) => {
    const fee = f.fee_minor ? ` · fee ${fmtAmount(f.fee_minor, f.currency)}` : "";
    const processor = f.source ? f.source.charAt(0).toUpperCase() + f.source.slice(1) : "Processor";
    nodes.push({ id: `f-${f.id}`, layer: 1, kind: "processor", title: `${processor} ${f.event_type}`, subtitle: f.external_id, meta: `${fmtAmount(f.amount_minor, f.currency)}${fee}`, ts: f.occurred_at, defect: defectOf(feDefect.get(f.id)) });
  });
  if (clientSorted.length && feSorted.length) {
    edges.push({ from: `c-${clientSorted[clientSorted.length - 1]!.id}`, to: `f-${feSorted[0]!.id}` });
  }

  les.forEach((l) => {
    nodes.push({ id: `l-${l.id}`, layer: 2, kind: "ledger", title: "ledger entry", subtitle: l.external_ref, meta: fmtAmount(l.amount_minor, l.currency), ts: l.occurred_at, defect: defectOf(leDefect.get(l.id)) });
  });
  let ledgerLinked = false;
  feSorted.forEach((f) => {
    les.filter((l) => l.external_ref === f.external_id).forEach((l) => {
      edges.push({ from: `f-${f.id}`, to: `l-${l.id}` });
      ledgerLinked = true;
    });
  });
  if (!ledgerLinked && feSorted.length) les.forEach((l) => edges.push({ from: `f-${feSorted[0]!.id}`, to: `l-${l.id}` }));

  payouts.forEach((p) => {
    const status = p.status ? ` · ${p.status}` : "";
    const arrival = p.arrival_at ? ` · arrives ${fmtDate(p.arrival_at)}` : "";
    nodes.push({ id: `p-${p.id}`, layer: 3, kind: "payout", title: "payout", subtitle: p.external_id, meta: `${fmtAmount(p.amount_minor, p.currency)}${status}${arrival}`, ts: p.occurred_at });
  });
  let payoutLinked = false;
  feSorted.forEach((f) => {
    payouts.filter((p) => p.external_id === f.payout_id).forEach((p) => {
      edges.push({ from: `f-${f.id}`, to: `p-${p.id}` });
      payoutLinked = true;
    });
  });
  if (!payoutLinked && feSorted.length) payouts.forEach((p) => edges.push({ from: `f-${feSorted[0]!.id}`, to: `p-${p.id}` }));

  const isTrace = key.startsWith("fi_txn_");

  return (
    <>
      <div className="page-head">
        <div>
          <div className="small muted" style={{ marginBottom: 6 }}>
            <Link href="/events">← Events</Link>
          </div>
          <h1>Transaction flow</h1>
          <div className="sub">
            {isTrace ? "Trace" : "Reference"} <span className="idcode">{key}</span> — {nodes.length} record{nodes.length === 1 ? "" : "s"} across the journey
          </div>
        </div>
      </div>

      {incidents.length > 0 && (
        <div className="error" style={{ marginBottom: 16 }}>
          <b>{incidents.length} defect{incidents.length === 1 ? "" : "s"} on this transaction.</b>{" "}
          {incidents.map((i) => (i.evidence?.message as string) ?? TYPE_LABEL[i.type] ?? i.type).join(" ")}
        </div>
      )}

      <div className="panel" style={{ padding: 20 }}>
        <TransactionGraph nodes={nodes} edges={edges} />
      </div>
    </>
  );
}
