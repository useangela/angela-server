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
  missingDispute: (ws: string, ref: string) =>
    `dsp:${ws}:dispute:${normRef(ref)}`,
  // Keyed by period end: each missed cycle is its own incident, not one that
  // silently re-opens.
  missingSubscriptionCharge: (ws: string, subRef: string, periodEnd: string) =>
    `sub:${ws}:${normRef(subRef)}:${periodEnd}`,
} satisfies Record<string, (...args: string[]) => string>;

export const SEVERITY_BY_TYPE: Record<IncidentType, "low" | "medium" | "high" | "critical"> = {
  payment_missing_ledger: "high",
  duplicate_ledger: "medium",
  missing_refund: "high",
  amount_mismatch: "high",
  currency_mismatch: "critical",
  // A lost dispute the books never recorded is cash you no longer have but
  // still count — the same overstatement as a missing refund, plus a fee.
  missing_dispute: "high",
  // Revenue you should have collected and didn't. Silent by nature: nothing
  // else can see an event that never happened.
  missing_subscription_charge: "high",
};
