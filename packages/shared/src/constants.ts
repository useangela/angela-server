import type { IncidentType } from "./types.js";

export const NORMALIZE_QUEUE_NAME = "normalize-queue";
export const NORMALIZE_DLQ_NAME = "normalize-dlq";

// Normalize a Stripe reference for matching: trim + lowercase. The raw value is
// always kept in incident evidence.
export function normRef(ref: string): string {
  return ref.trim().toLowerCase();
}

export function normCurrency(currency: string): string {
  return currency.trim().toLowerCase();
}

// Stable per-problem dedupe keys. Derived ONLY from the problem identity (rule
// + reference), never from run id/timestamp, so repeated batch runs upsert one
// incident row instead of duplicating. See reconcile design.
export const dedupeKey = {
  paymentMissingLedger: (ws: string, ref: string) =>
    `ml:${ws}:payment:${normRef(ref)}`,
  missingRefund: (ws: string, ref: string) =>
    `mr:${ws}:refund:${normRef(ref)}`,
  duplicateLedger: (ws: string, type: string, ref: string) =>
    `dup:${ws}:${type}:${normRef(ref)}`,
  amountMismatch: (ws: string, type: string, ref: string) =>
    `amt:${ws}:${type}:${normRef(ref)}`,
  currencyMismatch: (ws: string, type: string, ref: string) =>
    `ccy:${ws}:${type}:${normRef(ref)}`,
} satisfies Record<string, (...args: string[]) => string>;

export const SEVERITY_BY_TYPE: Record<IncidentType, "low" | "medium" | "high" | "critical"> = {
  payment_missing_ledger: "high",
  duplicate_ledger: "medium",
  missing_refund: "high",
  amount_mismatch: "high",
  currency_mismatch: "critical",
};
