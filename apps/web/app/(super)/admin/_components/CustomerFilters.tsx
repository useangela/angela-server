"use client";

import { useRouter, useSearchParams } from "next/navigation";

const STATUSES = [["", "All stages"], ["active", "Active"], ["stripe_connected", "Connecting"], ["created", "New"]];
const SORTS = [["risk", "Risk"], ["name", "Name"], ["events", "Last event"], ["reconcile", "Last reconcile"]];

export default function CustomerFilters() {
  const router = useRouter();
  const sp = useSearchParams();

  function set(key: string, value: string) {
    const p = new URLSearchParams(sp.toString());
    if (value) p.set(key, value);
    else p.delete(key);
    router.push(`/admin/customers?${p.toString()}`);
  }

  function onSearch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    set("q", String(new FormData(e.currentTarget).get("q") ?? "").trim());
  }

  return (
    <div className="filters-bar">
      <form onSubmit={onSearch} className="filters-search">
        <input name="q" defaultValue={sp.get("q") ?? ""} placeholder="Search customer…" className="filter-input" />
      </form>
      <select className="filter-select" value={sp.get("status") ?? ""} onChange={(e) => set("status", e.target.value)}>
        {STATUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
      <select className="filter-select" value={sp.get("sort") ?? "risk"} onChange={(e) => set("sort", e.target.value)}>
        {SORTS.map(([v, l]) => <option key={v} value={v}>Sort: {l}</option>)}
      </select>
    </div>
  );
}
