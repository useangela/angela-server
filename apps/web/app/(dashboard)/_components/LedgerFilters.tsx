"use client";

import { useRouter, useSearchParams } from "next/navigation";
import Dropdown from "./Dropdown";
import { multi } from "@/lib/filters";

const TYPES = [["", "All types"], ["payment", "Payment"], ["refund", "Refund"]];

export default function LedgerFilters({
  page,
  pages,
  currencies,
}: {
  page: number;
  pages: number;
  currencies: string[];
}) {
  const router = useRouter();
  const sp = useSearchParams();

  function withParam(key: string, value: string) {
    const p = new URLSearchParams(sp.toString());
    if (value) p.set(key, value);
    else p.delete(key);
    if (key !== "page") p.delete("page");
    return p;
  }
  const setParam = (key: string, value: string) => router.push(`/ledger?${withParam(key, value).toString()}`);
  const goPage = (n: number) => router.push(`/ledger?${withParam("page", String(n)).toString()}`);

  function onSearch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setParam("q", String(new FormData(e.currentTarget).get("q") ?? "").trim());
  }

  return (
    <div className="filters-bar">
      <form onSubmit={onSearch} className="filters-search">
        <input name="q" defaultValue={sp.get("q") ?? ""} placeholder="Search by reference…" className="filter-input" />
      </form>
      <Dropdown
        multiple
        ariaLabel="Type"
        values={multi(sp.get("type"))}
        onValuesChange={(vs) => setParam("type", vs.join(","))}
        options={TYPES.map(([value, label]) => ({ value, label }))}
      />
      {/* Options come from the data that actually exists — offering a currency
          with no rows behind it just looks like a broken filter. */}
      {currencies.length > 1 && (
        <Dropdown
          multiple
          ariaLabel="Currency"
          values={multi(sp.get("currency"))}
          onValuesChange={(vs) => setParam("currency", vs.join(","))}
          options={[{ value: "", label: "All currencies" }, ...currencies.map((c) => ({ value: c, label: c.toUpperCase() }))]}
        />
      )}
      <div className="pager">
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => goPage(page - 1)}>←</button>
        <span className="pager-info">{page} / {pages}</span>
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => goPage(page + 1)}>→</button>
      </div>
    </div>
  );
}
