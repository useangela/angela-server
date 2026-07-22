"use client";

import { useRouter, useSearchParams } from "next/navigation";
import Dropdown from "./Dropdown";
import { multi } from "@/lib/filters";

const TYPES = [
  ["", "All types"],
  ["payment_missing_ledger", "Payment missing from ledger"],
  ["duplicate_ledger", "Duplicate ledger entry"],
  ["missing_refund", "Missing refund"],
  ["amount_mismatch", "Amount mismatch"],
  ["currency_mismatch", "Currency mismatch"],
];
const SEVERITIES = [["", "Any severity"], ["critical", "Critical"], ["high", "High"], ["medium", "Medium"], ["low", "Low"]];
const STATUSES = [["", "Any status"], ["open", "Open"], ["reopened", "Reopened"], ["resolved", "Resolved"], ["ignored", "Ignored"]];
const DISPOS = [
  ["", "Any disposition"],
  ["unreviewed", "Unreviewed"],
  ["true_positive", "Real"],
  ["false_positive", "False positive"],
  ["duplicate", "Duplicate"],
  ["wont_fix", "Won't fix"],
];

export default function IncidentFilters({ page, pages }: { page: number; pages: number }) {
  const router = useRouter();
  const sp = useSearchParams();

  function withParam(key: string, value: string) {
    const p = new URLSearchParams(sp.toString());
    if (value) p.set(key, value);
    else p.delete(key);
    if (key !== "page") p.delete("page");
    return p;
  }
  const setParam = (key: string, value: string) => router.push(`/incidents?${withParam(key, value).toString()}`);
  const goPage = (n: number) => router.push(`/incidents?${withParam("page", String(n)).toString()}`);

  function onSearch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setParam("q", String(new FormData(e.currentTarget).get("q") ?? "").trim());
  }

  return (
    <div className="filters-bar">
      <form onSubmit={onSearch} className="filters-search">
        <input name="q" defaultValue={sp.get("q") ?? ""} placeholder="Search by subject…" className="filter-input" />
      </form>
      <Dropdown multiple ariaLabel="Type" values={multi(sp.get("type"))} onValuesChange={(vs) => setParam("type", vs.join(","))}
        options={TYPES.map(([value, label]) => ({ value, label }))} />
      <Dropdown multiple ariaLabel="Severity" values={multi(sp.get("severity"))} onValuesChange={(vs) => setParam("severity", vs.join(","))}
        options={SEVERITIES.map(([value, label]) => ({ value, label }))} />
      <Dropdown multiple ariaLabel="Status" values={multi(sp.get("status"))} onValuesChange={(vs) => setParam("status", vs.join(","))}
        options={STATUSES.map(([value, label]) => ({ value, label }))} />
      <Dropdown multiple ariaLabel="Disposition" values={multi(sp.get("disposition"))} onValuesChange={(vs) => setParam("disposition", vs.join(","))}
        options={DISPOS.map(([value, label]) => ({ value, label }))} />
      <div className="pager">
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => goPage(page - 1)}>←</button>
        <span className="pager-info">{page} / {pages}</span>
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => goPage(page + 1)}>→</button>
      </div>
    </div>
  );
}
