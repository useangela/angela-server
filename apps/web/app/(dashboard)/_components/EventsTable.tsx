"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { FinancialEvent } from "@/lib/db";
import { fmtAmount, fmtDate } from "@/lib/format";

export default function EventsTable({
  rows,
  filtered = false,
  emptyText = "No events yet.",
}: {
  rows: FinancialEvent[];
  filtered?: boolean;
  /** Wording for the unfiltered empty state — callers scoped to one entity say what's missing there. */
  emptyText?: string;
}) {
  const router = useRouter();
  if (rows.length === 0) {
    // "No events yet" is only true when nothing is filtered — otherwise it reads
    // as though the filter is broken rather than simply matching nothing.
    return (
      <div className="table-wrap">
        <p className="empty">
          {filtered ? (
            <>
              No events match these filters.{" "}
              <Link href="/events">Clear filters</Link>
            </>
          ) : (
            emptyText
          )}
        </p>
      </div>
    );
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th>Type</th><th>ID</th><th className="num">Amount</th><th>Status</th><th>Reconciled</th><th>Occurred</th></tr>
        </thead>
        <tbody>
          {rows.map((e) => (
            <tr
              key={e.id}
              onClick={() => router.push(`/transactions/${encodeURIComponent(e.trace_id ?? e.external_id)}`)}
              style={{ cursor: "pointer" }}
              title="View transaction flow"
            >
              <td style={{ textTransform: "capitalize" }}>{e.event_type}</td>
              <td><span className="idcode">{e.external_id}</span></td>
              <td className="num">{fmtAmount(e.amount_minor, e.currency)}</td>
              <td className="muted">{e.status}</td>
              <td>
                {/* "unmatched", not "pending" — the Status column already means the
                    processor's status, and two different Pendings is why the filter
                    looked broken. */}
                {e.reconciled_at
                  ? <span className="status status-resolved">matched</span>
                  : <span className="status status-open">unmatched</span>}
              </td>
              <td className="muted mono small">{fmtDate(e.occurred_at)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
