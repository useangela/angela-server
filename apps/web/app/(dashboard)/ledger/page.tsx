import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import type { LedgerEntry } from "@/lib/db";
import { fmtAmount, fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";

export default async function LedgerPage() {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);
  const { data } = await supabase
    .from("ledger_entries")
    .select("*")
    .eq("workspace_id", ws.id)
    .eq("environment", environment)
    .order("occurred_at", { ascending: false });
  const rows = (data ?? []) as LedgerEntry[];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Ledger</h1>
          <div className="sub">Entries imported from your internal ledger</div>
        </div>
      </div>
      <div className="table-wrap">
        {rows.length === 0 ? (
          <p className="empty">No ledger entries yet. Import a CSV to reconcile against.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Type</th><th>Reference</th><th className="num">Amount</th><th>Recorded</th><th className="num">Row</th></tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.id}>
                  <td style={{ textTransform: "capitalize" }}>{l.entry_type}</td>
                  <td><span className="idcode">{l.external_ref}</span></td>
                  <td className="num">{fmtAmount(l.amount_minor, l.currency)}</td>
                  <td className="muted mono small">{fmtDate(l.occurred_at)}</td>
                  <td className="num muted">{l.source_row_num ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
