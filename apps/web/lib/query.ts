// A small field-scoped query language for global search.
//
//   order_10432                     bare terms fuzzy-match ids/references
//   type:payment status:succeeded   field filters
//   amount:>5000  amount:<=99       integer MINOR units, with an operator
//   trace:fi_txn_abc  ref:order_    prefix/substring match
//   severity:high incident:amount_mismatch
//   before:2026-07-01 after:2026-06-01
//   reconciled:true
//
// Unknown fields are reported rather than silently ignored — a typo'd filter
// that quietly returns everything is worse than an error.

export type AmountOp = ">" | ">=" | "<" | "<=" | "=";

export interface ParsedQuery {
  text: string[];
  type?: string; // payment | refund
  status?: string;
  severity?: string;
  incident?: string; // incident type
  currency?: string;
  ref?: string;
  trace?: string;
  source?: string;
  reconciled?: boolean;
  amount?: { op: AmountOp; minor: number };
  before?: string;
  after?: string;
  errors: string[];
}

export const QUERY_FIELDS = [
  "type",
  "status",
  "severity",
  "incident",
  "currency",
  "ref",
  "trace",
  "source",
  "reconciled",
  "amount",
  "before",
  "after",
] as const;

/** Split on whitespace but keep "quoted phrases" together. */
function tokenize(input: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input))) out.push(m[1] ?? m[2] ?? "");
  return out.filter(Boolean);
}

function parseDate(v: string): string | null {
  // Accept YYYY-MM-DD or a full ISO timestamp.
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function parseQuery(input: string): ParsedQuery {
  const q: ParsedQuery = { text: [], errors: [] };
  for (const tok of tokenize(input.trim())) {
    const m = /^([a-zA-Z_]+):(.*)$/.exec(tok);
    if (!m) {
      q.text.push(tok);
      continue;
    }
    const field = m[1]!.toLowerCase();
    const value = m[2]!;
    if (!value) {
      q.errors.push(`\`${field}:\` is missing a value`);
      continue;
    }
    switch (field) {
      case "type": {
        const v = value.toLowerCase();
        if (v !== "payment" && v !== "refund") q.errors.push(`type must be payment or refund (got "${value}")`);
        else q.type = v;
        break;
      }
      case "status":
        q.status = value.toLowerCase();
        break;
      case "severity": {
        const v = value.toLowerCase();
        if (!["low", "medium", "high", "critical"].includes(v)) q.errors.push(`severity must be low, medium, high or critical (got "${value}")`);
        else q.severity = v;
        break;
      }
      case "incident":
        q.incident = value.toLowerCase();
        break;
      case "currency":
        q.currency = value.toLowerCase();
        break;
      case "ref":
        q.ref = value;
        break;
      case "trace":
        q.trace = value;
        break;
      case "source":
        q.source = value.toLowerCase();
        break;
      case "reconciled": {
        const v = value.toLowerCase();
        if (v !== "true" && v !== "false") q.errors.push(`reconciled must be true or false (got "${value}")`);
        else q.reconciled = v === "true";
        break;
      }
      case "amount": {
        const am = /^(>=|<=|>|<|=)?\s*(-?\d+)$/.exec(value);
        if (!am) {
          q.errors.push(`amount must be an integer in minor units, optionally with an operator — e.g. amount:>5000 (got "${value}")`);
          break;
        }
        q.amount = { op: (am[1] as AmountOp) ?? "=", minor: parseInt(am[2]!, 10) };
        break;
      }
      case "before":
      case "after": {
        const iso = parseDate(value);
        if (!iso) q.errors.push(`${field} must be a date like 2026-07-01 (got "${value}")`);
        else if (field === "before") q.before = iso;
        else q.after = iso;
        break;
      }
      default:
        q.errors.push(`unknown field \`${field}\` — try: ${QUERY_FIELDS.join(", ")}`);
    }
  }
  return q;
}

/** True when the query constrains nothing (so we shouldn't dump the whole table). */
export function isEmptyQuery(q: ParsedQuery): boolean {
  return (
    q.text.length === 0 &&
    !q.type && !q.status && !q.severity && !q.incident && !q.currency &&
    !q.ref && !q.trace && !q.source && q.reconciled === undefined &&
    !q.amount && !q.before && !q.after
  );
}

/**
 * Which entities a query can match. A field an entity doesn't understand
 * excludes that entity entirely — `severity:high` means incidents, and
 * returning unrelated payments would be wrong, not helpful.
 */
export function targets(q: ParsedQuery): { events: boolean; ledger: boolean; incidents: boolean; payouts: boolean } {
  const incidentOnly = !!q.severity || !!q.incident;
  const eventish = !!q.source || q.reconciled !== undefined;
  return {
    events: !incidentOnly,
    ledger: !incidentOnly && !eventish && !q.status,
    incidents: !eventish && !q.currency && !q.amount && !q.type,
    payouts: !incidentOnly && !eventish && !q.type,
  };
}
