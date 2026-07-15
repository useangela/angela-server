"use client";

import { useRouter, useSearchParams } from "next/navigation";

const TYPES = [["", "All types"], ["payment", "Payment"], ["refund", "Refund"]];
const RECS = [["", "Any state"], ["matched", "Matched"], ["pending", "Unmatched"]];
const LABEL: Record<string, string> = {
  succeeded: "Succeeded",
  pending: "Pending",
  failed: "Failed",
  refunded: "Refunded",
  partially_refunded: "Partially refunded",
  canceled: "Canceled",
};

export default function EventsFilters({
  page,
  pages,
  statuses,
}: {
  page: number;
  pages: number;
  statuses: string[];
}) {
  const router = useRouter();
  const sp = useSearchParams();

  function withParam(key: string, value: string) {
    const p = new URLSearchParams(sp.toString());
    if (value) p.set(key, value);
    else p.delete(key);
    if (key !== "page") p.delete("page"); // any filter change returns to page 1
    return p;
  }
  const setParam = (key: string, value: string) => router.push(`/events?${withParam(key, value).toString()}`);
  const goPage = (n: number) => router.push(`/events?${withParam("page", String(n)).toString()}`);

  function onSearch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const q = String(new FormData(e.currentTarget).get("q") ?? "").trim();
    setParam("q", q);
  }

  return (
    <div className="filters-bar">
      <form onSubmit={onSearch} className="filters-search">
        <input name="q" defaultValue={sp.get("q") ?? ""} placeholder="Search by ID…" className="filter-input" />
      </form>
      <select className="filter-select" value={sp.get("type") ?? ""} onChange={(e) => setParam("type", e.target.value)}>
        {TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
      {/* Only statuses that exist here — offering "Failed" when nothing has ever
          failed just looks like the filter is broken. */}
      {statuses.length > 1 && (
        <select className="filter-select" value={sp.get("status") ?? ""} onChange={(e) => setParam("status", e.target.value)}>
          <option value="">All statuses</option>
          {statuses.map((s) => <option key={s} value={s}>{LABEL[s] ?? s}</option>)}
        </select>
      )}
      <select className="filter-select" value={sp.get("rec") ?? ""} onChange={(e) => setParam("rec", e.target.value)}>
        {RECS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
      <div className="pager">
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => goPage(page - 1)}>←</button>
        <span className="pager-info">{page} / {pages}</span>
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => goPage(page + 1)}>→</button>
      </div>
    </div>
  );
}
