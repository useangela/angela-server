"use client";

import { useRouter, useSearchParams } from "next/navigation";

export default function SubscriptionFilters({
  page,
  pages,
  statuses,
  intervals,
}: {
  page: number;
  pages: number;
  statuses: string[];
  intervals: string[];
}) {
  const router = useRouter();
  const sp = useSearchParams();

  function withParam(key: string, value: string) {
    const p = new URLSearchParams(sp.toString());
    if (value) p.set(key, value);
    else p.delete(key);
    // Any filter change invalidates the current page — page 7 of the old result
    // set is meaningless against the new one.
    if (key !== "page") p.delete("page");
    return p;
  }
  const setParam = (key: string, value: string) => router.push(`/subscriptions?${withParam(key, value).toString()}`);
  const goPage = (n: number) => router.push(`/subscriptions?${withParam("page", String(n)).toString()}`);

  function onSearch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setParam("q", String(new FormData(e.currentTarget).get("q") ?? "").trim());
  }

  return (
    <div className="filters-bar">
      <form onSubmit={onSearch} className="filters-search">
        <input name="q" defaultValue={sp.get("q") ?? ""} placeholder="Search by subscription id…" className="filter-input" />
      </form>
      {/* Options come from the data that actually exists — offering a status with
          no rows behind it just looks like a broken filter. */}
      {statuses.length > 1 && (
        <select className="filter-select" value={sp.get("status") ?? ""} onChange={(e) => setParam("status", e.target.value)}>
          <option value="">All statuses</option>
          {statuses.map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
        </select>
      )}
      {intervals.length > 1 && (
        <select className="filter-select" value={sp.get("interval") ?? ""} onChange={(e) => setParam("interval", e.target.value)}>
          <option value="">All intervals</option>
          {intervals.map((i) => <option key={i} value={i}>/ {i}</option>)}
        </select>
      )}
      {/* The reason this page exists: money that should have been collected. */}
      <select className="filter-select" value={sp.get("due") ?? ""} onChange={(e) => setParam("due", e.target.value)}>
        <option value="">All subscriptions</option>
        <option value="1">Due only</option>
      </select>
      <div className="pager">
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => goPage(page - 1)}>←</button>
        <span className="pager-info">{page} / {pages}</span>
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => goPage(page + 1)}>→</button>
      </div>
    </div>
  );
}
