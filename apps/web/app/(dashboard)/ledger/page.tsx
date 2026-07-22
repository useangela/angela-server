import { createClient } from "@/lib/supabase/server";
import { getActiveWorkspace, getActiveEnvironment, getMyRole, canDispose } from "@/lib/workspace";
import { multi } from "@/lib/filters";
import type { LedgerEntry } from "@/lib/db";
import LedgerTable from "../_components/LedgerTable";
import LedgerFilters from "../_components/LedgerFilters";
import UploadLedger from "../_components/UploadLedger";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 25;

interface SP {
  type?: string;
  currency?: string;
  q?: string;
  page?: string;
  uploaded?: string;
  error?: string;
}

export default async function LedgerPage({ searchParams }: { searchParams: SP }) {
  const ws = await getActiveWorkspace();
  if (!ws) return null;
  const supabase = createClient();
  const environment = await getActiveEnvironment(ws.id);
  const canUpload = canDispose(await getMyRole(ws.id));

  const page = Math.max(1, parseInt(searchParams.page ?? "1", 10) || 1);
  const from = (page - 1) * PAGE_SIZE;

  // Server-side filter + paginate: only a page of rows leaves the DB.
  let query = supabase
    .from("ledger_entries")
    .select("*", { count: "exact" })
    .eq("workspace_id", ws.id)
    .eq("environment", environment);
  const types = multi(searchParams.type);
  const currencies_ = multi(searchParams.currency);
  if (types.length) query = query.in("entry_type", types);
  if (currencies_.length) query = query.in("currency", currencies_);
  if (searchParams.q) query = query.ilike("external_ref", `%${searchParams.q}%`);
  query = query.order("occurred_at", { ascending: false }).range(from, from + PAGE_SIZE - 1);

  // Only offer currencies that actually exist here — a filter that can never
  // match reads as broken.
  const { data: curRows } = await supabase
    .from("ledger_entries")
    .select("currency")
    .eq("workspace_id", ws.id)
    .eq("environment", environment)
    .limit(1000);
  const currencies = Array.from(new Set(((curRows ?? []) as { currency: string }[]).map((r) => r.currency))).sort();

  const { data, count } = await query;
  const rows = (data ?? []) as LedgerEntry[];
  const total = count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const filtered = Boolean(searchParams.type || searchParams.currency || searchParams.q);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Ledger</h1>
          <div className="sub">{total} entr{total === 1 ? "y" : "ies"} — click a row to trace the transaction</div>
        </div>
        {canUpload && <UploadLedger environment={environment} />}
      </div>
      {searchParams.uploaded && (
        <div className="reveal-box">
          <div className="reveal-title">CSV uploaded — importing into {environment} now.</div>
          <p className="muted small" style={{ margin: 0 }}>
            Entries appear here within a moment. Refresh if you don&apos;t see them yet.
          </p>
        </div>
      )}
      {searchParams.error && <p className="error">{searchParams.error}</p>}
      <LedgerFilters page={page} pages={pages} currencies={currencies} />
      <LedgerTable rows={rows} filtered={filtered} />
    </>
  );
}
