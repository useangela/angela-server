import { ValidationError } from "./errors.js";

// Currency-aware minor-unit conversion. Comparison logic always works in
// integer minor units; exponents here are for parsing CSV decimals and for
// display formatting only.

const ZERO_DECIMAL = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga",
  "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);
const THREE_DECIMAL = new Set(["bhd", "jod", "kwd", "omr", "tnd"]);

export function currencyExponent(currency: string): number {
  const c = currency.trim().toLowerCase();
  if (ZERO_DECIMAL.has(c)) return 0;
  if (THREE_DECIMAL.has(c)) return 3;
  return 2;
}

// Parse a CSV decimal amount ("19.99", "1,250.00", 2000) into integer minor
// units for the given currency. Rounds to avoid float error.
export function amountToMinor(amount: string | number, currency: string): number {
  const exp = currencyExponent(currency);
  const n =
    typeof amount === "number"
      ? amount
      : parseFloat(String(amount).replace(/[,\s]/g, ""));
  if (!Number.isFinite(n)) {
    throw new ValidationError("invalid_amount", `Invalid amount: ${JSON.stringify(amount)}`, {
      field: "amount",
      received: String(amount),
      currency,
    });
  }
  return Math.round(n * 10 ** exp);
}

export function minorToDisplay(minor: number, currency: string): string {
  const exp = currencyExponent(currency);
  return (minor / 10 ** exp).toFixed(exp);
}
