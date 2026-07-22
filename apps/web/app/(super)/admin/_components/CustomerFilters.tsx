"use client";

import { useRouter, useSearchParams } from "next/navigation";
import Dropdown from "@/app/(dashboard)/_components/Dropdown";
import { multi } from "@/lib/filters";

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
      <Dropdown multiple ariaLabel="Stage" values={multi(sp.get("status"))} onValuesChange={(vs) => set("status", vs.join(","))}
        options={STATUSES.map(([value, label]) => ({ value, label }))} />
      <Dropdown ariaLabel="Sort" value={sp.get("sort") ?? "risk"} onChange={(v) => set("sort", v)}
        options={SORTS.map(([value, label]) => ({ value, label: `Sort: ${label}` }))} />
    </div>
  );
}
