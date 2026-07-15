"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Subscription } from "@/lib/db";
import { fmtAmount, fmtDate } from "@/lib/format";

const STATUS_CLASS: Record<string, string> = {
  active: "status-resolved",
  trialing: "status-resolved",
  past_due: "status-open",
  paused: "status-ignored",
  canceled: "status-ignored",
};

/** `overdue` is decided on the server: deriving it from Date.now() during render
 *  would let the badge differ between server and client markup. */
export type SubscriptionRow = Subscription & { overdue: boolean };

export default function SubscriptionsTable({ rows, filtered = false }: { rows: SubscriptionRow[]; filtered?: boolean }) {
  const router = useRouter();

  if (rows.length === 0) {
    return (
      <div className="table-wrap">
        <p className="empty">
          {filtered ? (
            <>No subscriptions match these filters. <Link href="/subscriptions">Clear filters</Link></>
          ) : (
            "No subscriptions yet. Record them with fi.processor.recordSubscription(…)."
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Subscription</th><th>Status</th><th className="num">Amount</th>
            <th>Interval</th><th>Period ends</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr
              key={s.id}
              onClick={() => router.push(`/subscriptions/${encodeURIComponent(s.external_id)}`)}
              style={{ cursor: "pointer" }}
              title="View charges and flow"
            >
              <td><span className="idcode">{s.external_id}</span></td>
              <td><span className={`status ${STATUS_CLASS[s.status] ?? "status-ignored"}`}>{s.status.replace(/_/g, " ")}</span></td>
              <td className="num">{fmtAmount(s.amount_minor, s.currency)}</td>
              <td className="muted">{s.interval ? `/ ${s.interval}` : "—"}</td>
              <td className={s.overdue ? "" : "muted"}>
                <span className="mono small">{fmtDate(s.current_period_end)}</span>
                {s.overdue && <span className="you" style={{ marginLeft: 8 }}>due</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
