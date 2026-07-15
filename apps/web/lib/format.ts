export const TYPE_LABEL: Record<string, string> = {
  payment_missing_ledger: "Payment missing from ledger",
  duplicate_ledger: "Duplicate ledger entry",
  missing_refund: "Missing refund",
  amount_mismatch: "Amount mismatch",
  currency_mismatch: "Currency mismatch",
  missing_dispute: "Lost dispute not booked",
  missing_subscription_charge: "Subscription charge never taken",
};

const ZERO = new Set(["jpy", "krw", "vnd", "clp", "xof", "xaf"]);
const THREE = new Set(["bhd", "kwd", "omr", "jod", "tnd"]);
function expo(c: string): number {
  const x = c.toLowerCase();
  return ZERO.has(x) ? 0 : THREE.has(x) ? 3 : 2;
}

export function fmtAmount(minor: number, currency: string): string {
  const e = expo(currency);
  const v = (minor / 10 ** e).toLocaleString("en-US", {
    minimumFractionDigits: e,
    maximumFractionDigits: e,
  });
  return `${v} ${currency.toUpperCase()}`;
}

export function fmtDate(ts: string | null): string {
  if (!ts) return "—";
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ") + "Z";
}

export const SEVERITY_VARS: Record<string, string> = {
  critical: "var(--crit)",
  high: "var(--high)",
  medium: "var(--med)",
  low: "var(--low)",
};

export const SEVERITY_ORDER = ["critical", "high", "medium", "low"] as const;
