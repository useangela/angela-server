import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import type { FinancialEvent, LedgerEntry, Incident, Payout } from "@/lib/db";
import { fmtAmount, fmtDate, TYPE_LABEL } from "@/lib/format";
import { parseQuery, isEmptyQuery, targets, type ParsedQuery, type AmountOp } from "@/lib/query";
import SearchBox from "../_components/SearchBox";

export const dynamic = "force-dynamic";
const LIMIT = 25;

/* eslint-disable @typescript-eslint/no-explicit-any */
function amountFilter(qb: any, col: string, a: { op: AmountOp; minor: number }) {
  switch (a.op) {
    case ">": return qb.gt(col, a.minor);
    case ">=": return qb.gte(col, a.minor);
    case "<": return qb.lt(col, a.minor);
    case "<=": return qb.lte(col, a.minor);
    default: return qb.eq(col, a.minor);
  }
}
function textFilter(qb: any, terms: string[], cols: string[]) {
  for (const t of terms) {
    const esc = t.replace(/[%,()]/g, "");
    if (!esc) continue;
    qb = qb.or(cols.map((c) => `${c}.ilike.%${esc}%`).join(","));
  }
  return qb;
}

export default async function SearchPage({ searchParams }: { searchParams: { q?: string } }) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);

  const raw = (searchParams.q ?? "").trim();
  const q: ParsedQuery = parseQuery(raw);
  const empty = !raw || isEmptyQuery(q);
  const t = targets(q);

  let events: FinancialEvent[] = [];
  let ledger: LedgerEntry[] = [];
  let incidents: Incident[] = [];
  let payouts: Payout[] = [];

  if (!empty && q.errors.length === 0) {
    const base = (table: string) =>
      supabase.from(table).select("*").eq("workspace_id", ws.id).eq("environment", environment);

    if (t.events) {
      let x = base("financial_events");
      if (q.type) x = x.eq("event_type", q.type);
      if (q.status) x = x.eq("status", q.status);
      if (q.currency) x = x.eq("currency", q.currency);
      if (q.source) x = x.eq("source", q.source);
      if (q.ref) x = x.ilike("external_id", `%${q.ref}%`);
      if (q.trace) x = x.ilike("trace_id", `${q.trace}%`);
      if (q.reconciled === true) x = x.not("reconciled_at", "is", null);
      if (q.reconciled === false) x = x.is("reconciled_at", null);
      if (q.amount) x = amountFilter(x, "amount_minor", q.amount);
      if (q.before) x = x.lt("occurred_at", q.before);
      if (q.after) x = x.gte("occurred_at", q.after);
      x = textFilter(x, q.text, ["external_id", "trace_id"]);
      const { data } = await x.order("occurred_at", { ascending: false }).limit(LIMIT);
      events = (data ?? []) as FinancialEvent[];
    }
    if (t.ledger) {
      let x = base("ledger_entries");
      if (q.type) x = x.eq("entry_type", q.type);
      if (q.currency) x = x.eq("currency", q.currency);
      if (q.ref) x = x.ilike("external_ref", `%${q.ref}%`);
      if (q.trace) x = x.ilike("trace_id", `${q.trace}%`);
      if (q.amount) x = amountFilter(x, "amount_minor", q.amount);
      if (q.before) x = x.lt("occurred_at", q.before);
      if (q.after) x = x.gte("occurred_at", q.after);
      x = textFilter(x, q.text, ["external_ref", "trace_id"]);
      const { data } = await x.order("occurred_at", { ascending: false }).limit(LIMIT);
      ledger = (data ?? []) as LedgerEntry[];
    }
    if (t.incidents) {
      let x = base("incidents");
      if (q.incident) x = x.eq("type", q.incident);
      if (q.severity) x = x.eq("severity", q.severity);
      if (q.status) x = x.eq("status", q.status);
      if (q.ref) x = x.ilike("subject_external_id", `%${q.ref}%`);
      if (q.before) x = x.lt("created_at", q.before);
      if (q.after) x = x.gte("created_at", q.after);
      x = textFilter(x, q.text, ["subject_external_id"]);
      const { data } = await x.order("created_at", { ascending: false }).limit(LIMIT);
      incidents = (data ?? []) as Incident[];
    }
    if (t.payouts) {
      let x = base("payouts");
      if (q.currency) x = x.eq("currency", q.currency);
      if (q.status) x = x.eq("status", q.status);
      if (q.ref) x = x.ilike("external_id", `%${q.ref}%`);
      if (q.trace) x = x.ilike("trace_id", `${q.trace}%`);
      if (q.amount) x = amountFilter(x, "amount_minor", q.amount);
      if (q.before) x = x.lt("occurred_at", q.before);
      if (q.after) x = x.gte("occurred_at", q.after);
      x = textFilter(x, q.text, ["external_id", "trace_id"]);
      const { data } = await x.order("occurred_at", { ascending: false }).limit(LIMIT);
      payouts = (data ?? []) as Payout[];
    }
  }

  const total = events.length + ledger.length + incidents.length + payouts.length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Search</h1>
          <div className="sub">
            Everything in <b>{environment}</b> — events, ledger, incidents and payouts
          </div>
        </div>
      </div>

      <SearchBox initial={raw} />

      {q.errors.length > 0 && (
        <div className="error" style={{ marginBottom: 16 }}>
          {q.errors.map((e, i) => <div key={i}>{e}</div>)}
        </div>
      )}

      {empty && q.errors.length === 0 && (
        <div className="panel">
          <h2>Query language</h2>
          <div className="qhelp">
            <div><code className="idcode">order_10432</code> <span className="muted">bare words fuzzy-match ids, references and traces</span></div>
            <div><code className="idcode">type:payment</code> <code className="idcode">type:refund</code></div>
            <div><code className="idcode">status:succeeded</code> <code className="idcode">reconciled:false</code></div>
            <div><code className="idcode">amount:&gt;5000</code> <span className="muted">integer minor units — 5000 = $50.00; also &lt; &gt;= &lt;= =</span></div>
            <div><code className="idcode">currency:usd</code> <code className="idcode">source:stripe</code></div>
            <div><code className="idcode">ref:order_</code> <code className="idcode">trace:ag_txn_</code></div>
            <div><code className="idcode">severity:high</code> <code className="idcode">incident:amount_mismatch</code> <span className="muted">incidents only</span></div>
            <div><code className="idcode">after:2026-07-01</code> <code className="idcode">before:2026-08-01</code></div>
          </div>
        </div>
      )}

      {!empty && q.errors.length === 0 && (
        <>
          <div className="small muted" style={{ marginBottom: 12 }}>
            {total === 0 ? "No matches." : `${total} match${total === 1 ? "" : "es"}`}
            {total >= LIMIT ? ` (showing first ${LIMIT} per section)` : ""}
          </div>

          {events.length > 0 && (
            <>
              <div className="section-title">Processor events ({events.length})</div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Type</th><th>ID</th><th className="num">Amount</th><th>Status</th><th>Occurred</th></tr></thead>
                  <tbody>
                    {events.map((e) => (
                      <tr key={e.id}>
                        <td style={{ textTransform: "capitalize" }}>{e.event_type}</td>
                        <td><Link href={`/transactions/${encodeURIComponent(e.trace_id ?? e.external_id)}`} className="idcode">{e.external_id}</Link></td>
                        <td className="num">{fmtAmount(e.amount_minor, e.currency)}</td>
                        <td className="muted">{e.status}</td>
                        <td className="muted mono small">{fmtDate(e.occurred_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {ledger.length > 0 && (
            <>
              <div className="section-title">Ledger entries ({ledger.length})</div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Type</th><th>Reference</th><th className="num">Amount</th><th>Occurred</th></tr></thead>
                  <tbody>
                    {ledger.map((l) => (
                      <tr key={l.id}>
                        <td style={{ textTransform: "capitalize" }}>{l.entry_type}</td>
                        <td><Link href={`/transactions/${encodeURIComponent(l.trace_id ?? l.external_ref)}`} className="idcode">{l.external_ref}</Link></td>
                        <td className="num">{fmtAmount(l.amount_minor, l.currency)}</td>
                        <td className="muted mono small">{fmtDate(l.occurred_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {incidents.length > 0 && (
            <>
              <div className="section-title">Incidents ({incidents.length})</div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Severity</th><th>Type</th><th>Subject</th><th>Status</th></tr></thead>
                  <tbody>
                    {incidents.map((i) => (
                      <tr key={i.id}>
                        <td className={`spine spine-${i.severity}`}><span className={`sev sev-${i.severity}`}>{i.severity}</span></td>
                        <td>{TYPE_LABEL[i.type] ?? i.type}</td>
                        <td>{i.subject_external_id ? <Link href={`/transactions/${encodeURIComponent(i.subject_external_id)}`} className="idcode">{i.subject_external_id}</Link> : "—"}</td>
                        <td><span className={`status status-${i.status}`}>{i.status}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {payouts.length > 0 && (
            <>
              <div className="section-title">Payouts ({payouts.length})</div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Payout</th><th className="num">Amount</th><th>Status</th><th>Occurred</th></tr></thead>
                  <tbody>
                    {payouts.map((p) => (
                      <tr key={p.id}>
                        <td>{p.trace_id ? <Link href={`/transactions/${encodeURIComponent(p.trace_id)}`} className="idcode">{p.external_id}</Link> : <span className="idcode">{p.external_id}</span>}</td>
                        <td className="num">{fmtAmount(p.amount_minor, p.currency)}</td>
                        <td className="muted">{p.status ?? "—"}</td>
                        <td className="muted mono small">{fmtDate(p.occurred_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
