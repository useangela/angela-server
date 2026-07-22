"use client";

import { useRouter, useSearchParams } from "next/navigation";
import Dropdown from "./Dropdown";
import { multi } from "@/lib/filters";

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
        <Dropdown
          multiple
          ariaLabel="Status"
          values={multi(sp.get("status"))}
          onValuesChange={(vs) => setParam("status", vs.join(","))}
          options={[{ value: "", label: "All statuses" }, ...statuses.map((s) => ({ value: s, label: s.replace(/_/g, " ") }))]}
        />
      )}
      {intervals.length > 1 && (
        <Dropdown
          multiple
          ariaLabel="Interval"
          values={multi(sp.get("interval"))}
          onValuesChange={(vs) => setParam("interval", vs.join(","))}
          options={[{ value: "", label: "All intervals" }, ...intervals.map((i) => ({ value: i, label: `/ ${i}` }))]}
        />
      )}
      {/* The reason this page exists: money that should have been collected. */}
      <Dropdown
        ariaLabel="Due"
        value={sp.get("due") ?? ""}
        onChange={(v) => setParam("due", v)}
        options={[{ value: "", label: "All subscriptions" }, { value: "1", label: "Due only" }]}
      />
      <div className="pager">
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => goPage(page - 1)}>←</button>
        <span className="pager-info">{page} / {pages}</span>
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => goPage(page + 1)}>→</button>
      </div>
    </div>
  );
}
