import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace } from "@/lib/workspace";
import type { FinancialEvent } from "@/lib/db";
import { fmtAmount, fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function EventsPage() {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const { data } = await supabase.from("financial_events").select("*").eq("workspace_id", ws.id).order("occurred_at", { ascending: false });
  const rows = (data ?? []) as FinancialEvent[];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Processor events</h1>
          <div className="sub">Normalized payments &amp; refunds from your connected payment provider</div>
        </div>
      </div>
      <div className="table-wrap">
        {rows.length === 0 ? (
          <p className="empty">No events yet.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Type</th><th>ID</th><th className="num">Amount</th><th>Status</th><th>Reconciled</th><th>Occurred</th></tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id}>
                  <td style={{ textTransform: "capitalize" }}>{e.event_type}</td>
                  <td>
                    <Link href={`/transactions/${encodeURIComponent(e.trace_id ?? e.external_id)}`} className="idcode" title="View transaction flow">
                      {e.external_id}
                    </Link>
                  </td>
                  <td className="num">{fmtAmount(e.amount_minor, e.currency)}</td>
                  <td className="muted">{e.status}</td>
                  <td>
                    {e.reconciled_at
                      ? <span className="status status-resolved">matched</span>
                      : <span className="status status-open">pending</span>}
                  </td>
                  <td className="muted mono small">{fmtDate(e.occurred_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
