import { parse } from "csv-parse/sync";
import { amountToMinor, normCurrency, type LedgerEntryType } from "@angela/shared";

export interface NewLedgerRow {
  external_ref: string;
  entry_type: LedgerEntryType;
  amount_minor: number;
  currency: string;
  occurred_at: string; // ISO8601
  source_row_num: number;
}

export interface RowError {
  row: number;
  reason: string;
}

export interface ParseResult {
  rows: NewLedgerRow[];
  errors: RowError[];
}

const REF_KEYS = ["external_ref", "reference", "stripe_id", "txn_id", "id"];
const TS_KEYS = ["timestamp", "date", "occurred_at", "created"];

function pick(rec: Record<string, string>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (v != null && v !== "") return v;
  }
  return undefined;
}

function normType(raw: string): LedgerEntryType | null {
  const s = raw.trim().toLowerCase();
  if (s === "payment" || s === "charge" || s === "sale") return "payment";
  if (s === "refund" || s === "credit") return "refund";
  return null;
}

// Parse the internal ledger CSV into canonical rows. Bad rows are collected,
// not thrown, so one malformed line doesn't sink the whole import.
export function parseLedgerCsv(text: string): ParseResult {
  const records = parse(text, {
    columns: (header: string[]) => header.map((h) => h.trim().toLowerCase()),
    skip_empty_lines: true,
    trim: true,
  }) as Record<string, string>[];

  const rows: NewLedgerRow[] = [];
  const errors: RowError[] = [];

  records.forEach((rec, i) => {
    const rowNum = i + 2; // header is row 1
    try {
      const ref = pick(rec, REF_KEYS);
      if (!ref) throw new Error("missing reference");

      const entryType = normType(rec["type"] ?? rec["entry_type"] ?? "");
      if (!entryType) throw new Error(`invalid type: ${JSON.stringify(rec["type"] ?? rec["entry_type"])}`);

      const currency = rec["currency"];
      if (!currency) throw new Error("missing currency");

      const amount = rec["amount"];
      if (amount == null || amount === "") throw new Error("missing amount");

      const ts = pick(rec, TS_KEYS);
      if (!ts) throw new Error("missing timestamp");
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) throw new Error(`invalid timestamp: ${ts}`);

      rows.push({
        external_ref: ref,
        entry_type: entryType,
        amount_minor: amountToMinor(amount, currency),
        currency: normCurrency(currency),
        occurred_at: d.toISOString(),
        source_row_num: rowNum,
      });
    } catch (err) {
      errors.push({ row: rowNum, reason: (err as Error).message });
    }
  });

  return { rows, errors };
}
