import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment } from "@/lib/workspace";
import type { Subscription } from "@/lib/db";
import { fmtAmount, fmtDate } from "@/lib/format";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 25;

const STATUS_CLASS: Record<string, string> = {
  active: "status-resolved",
  trialing: "status-resolved",
  past_due: "status-open",
  paused: "status-ignored",
  canceled: "status-ignored",
};

export default async function SubscriptionsPage({
  searchParams,
}: {
  searchParams: { status?: string; q?: string; page?: string };
}) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);

  const page = Math.max(1, parseInt(searchParams.page ?? "1", 10) || 1);
  const from = (page - 1) * PAGE_SIZE;

  let query = supabase
    .from("subscriptions")
    .select("*", { count: "exact" })
    .eq("workspace_id", ws.id)
    .eq("environment", environment);
  if (searchParams.status) query = query.eq("status", searchParams.status);
  if (searchParams.q) query = query.ilike("external_id", `%${searchParams.q}%`);
  query = query.order("current_period_end", { ascending: false, nullsFirst: false }).range(from, from + PAGE_SIZE - 1);

  const { data, count } = await query;
  const rows = (data ?? []) as Subscription[];
  const total = count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const filtered = Boolean(searchParams.status || searchParams.q);
  const now = Date.now();

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Subscriptions</h1>
          <div className="sub">
            {total} subscription{total === 1 ? "" : "s"} — click one to see its charges
          </div>
        </div>
      </div>

      <div className="table-wrap">
        {rows.length === 0 ? (
          <p className="empty">
            {filtered ? (
              <>No subscriptions match these filters. <Link href="/subscriptions">Clear filters</Link></>
            ) : (
              "No subscriptions yet. Record them with fi.processor.recordSubscription(…)."
            )}
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Subscription</th><th>Status</th><th className="num">Amount</th>
                <th>Interval</th><th>Period ends</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => {
                // Overdue = live, but the period ended and we're past it.
                const overdue =
                  (s.status === "active" || s.status === "past_due") &&
                  s.current_period_end != null &&
                  new Date(s.current_period_end).getTime() < now;
                return (
                  <tr key={s.id}>
                    <td>
                      <Link href={`/subscriptions/${encodeURIComponent(s.external_id)}`} className="idcode">
                        {s.external_id}
                      </Link>
                    </td>
                    <td><span className={`status ${STATUS_CLASS[s.status] ?? "status-ignored"}`}>{s.status.replace(/_/g, " ")}</span></td>
                    <td className="num">{fmtAmount(s.amount_minor, s.currency)}</td>
                    <td className="muted">{s.interval ? `/ ${s.interval}` : "—"}</td>
                    <td className={overdue ? "" : "muted"}>
                      <span className="mono small">{fmtDate(s.current_period_end)}</span>
                      {overdue && <span className="you" style={{ marginLeft: 8 }}>due</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {pages > 1 && (
        <div className="pager" style={{ marginTop: 14, justifyContent: "flex-end" }}>
          <Link href={`/subscriptions?page=${Math.max(1, page - 1)}`} className="pager-btn" aria-disabled={page <= 1}>←</Link>
          <span className="pager-info">{page} / {pages}</span>
          <Link href={`/subscriptions?page=${Math.min(pages, page + 1)}`} className="pager-btn" aria-disabled={page >= pages}>→</Link>
        </div>
      )}
    </>
  );
}
