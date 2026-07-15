"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { LedgerEntry } from "@/lib/db";
import { fmtAmount, fmtDate } from "@/lib/format";

export default function LedgerTable({ rows, filtered = false }: { rows: LedgerEntry[]; filtered?: boolean }) {
  const router = useRouter();

  if (rows.length === 0) {
    return (
      <div className="table-wrap">
        <p className="empty">
          {filtered ? (
            <>
              No ledger entries match these filters. <Link href="/ledger">Clear filters</Link>
            </>
          ) : (
            "No ledger entries yet. Import a CSV to reconcile against."
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th>Type</th><th>Reference</th><th className="num">Amount</th><th>Recorded</th><th className="num">Row</th></tr>
        </thead>
        <tbody>
          {rows.map((l) => (
            <tr
              key={l.id}
              onClick={() => router.push(`/transactions/${encodeURIComponent(l.trace_id ?? l.external_ref)}`)}
              style={{ cursor: "pointer" }}
              title="View transaction flow"
            >
              <td style={{ textTransform: "capitalize" }}>{l.entry_type}</td>
              <td><span className="idcode">{l.external_ref}</span></td>
              <td className="num">{fmtAmount(l.amount_minor, l.currency)}</td>
              <td className="muted mono small">{fmtDate(l.occurred_at)}</td>
              <td className="num muted">{l.source_row_num ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
