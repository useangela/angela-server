import {
  normRef,
  normCurrency,
  dedupeKey,
  SEVERITY_BY_TYPE,
  minorToDisplay,
} from "@angela/shared";
import type {
  FinancialEvent,
  LedgerEntry,
  Subscription,
  IncidentType,
  IncidentSeverity,
} from "@angela/shared";

export interface NewIncident {
  type: IncidentType;
  severity: IncidentSeverity;
  dedupe_key: string;
  financial_event_id: string | null;
  ledger_entry_id: string | null;
  subject_external_id: string;
  evidence: Record<string, unknown>;
}

export interface EngineResult {
  incidents: NewIncident[];
  cleanEventIds: string[]; // matched clean -> set reconciled_at
  incidentEventIds: string[]; // produced a mismatch -> keep reconciled_at null
}

/**
 * Amount-match policy for Rule 4. The default ({}) is exact equality — a matched
 * pair whose amounts differ by even one minor unit is an incident. Relaxations
 * suppress structural false positives without hiding real drift:
 *   - feeNet: the ledger booked net-of-fee, so gross(ev) − fee == ledger.
 *   - tolerance: allow |delta| ≤ max(minMinor, bps·base) for FX rounding.
 */
export interface AmountPolicy {
  toleranceBps?: number; // e.g. 5 = 0.05% of the larger side
  toleranceMinMinor?: number; // absolute floor on tolerance, in minor units
  feeNet?: boolean; // allow gross − processor fee == ledger amount
}

export const EXACT_POLICY: AmountPolicy = {};

/**
 * Decide whether a processor amount reconciles against a ledger amount under a
 * policy. Returns which relaxation matched (for evidence) and the signed residual.
 */
export function amountsReconcile(
  ev: FinancialEvent,
  lg: LedgerEntry,
  policy: AmountPolicy,
): { ok: boolean; reason: "exact" | "fee_net" | "tolerance" | "mismatch"; residualMinor: number } {
  const diff = ev.amount_minor - lg.amount_minor;
  if (diff === 0) return { ok: true, reason: "exact", residualMinor: 0 };

  if (policy.feeNet && ev.fee_minor != null && ev.amount_minor - ev.fee_minor === lg.amount_minor) {
    return { ok: true, reason: "fee_net", residualMinor: 0 };
  }

  const bps = policy.toleranceBps ?? 0;
  const minMinor = policy.toleranceMinMinor ?? 0;
  if (bps > 0 || minMinor > 0) {
    const base = Math.max(Math.abs(ev.amount_minor), Math.abs(lg.amount_minor));
    const eps = Math.max(minMinor, Math.round((base * bps) / 10_000));
    if (Math.abs(diff) <= eps) return { ok: true, reason: "tolerance", residualMinor: diff };
  }

  return { ok: false, reason: "mismatch", residualMinor: diff };
}

export interface EngineOptions {
  workspaceId: string;
  now: Date;
  gracePeriodHours: number;
  amountPolicy?: AmountPolicy; // defaults to exact equality
  /** Recurring billing containers, for the missed-charge rule. Data rather than
   *  config, but it's a third input the two-sided signature has no room for. */
  subscriptions?: Subscription[];
}

// Only settled money is reconcilable. Pending/failed/canceled legitimately
// aren't booked, so never flag them as "missing".
function isSettled(ev: FinancialEvent): boolean {
  if (ev.event_type === "payment") {
    return (
      ev.status === "succeeded" ||
      ev.status === "refunded" ||
      ev.status === "partially_refunded"
    );
  }
  if (ev.event_type === "dispute") {
    // Only a LOST dispute is settled money-out. A won dispute returns the funds
    // and an open one hasn't moved anything — neither belongs in the books, so
    // neither can be "missing" from them.
    return ev.status === "lost";
  }
  return ev.status === "succeeded"; // refund
}

function displayAmount(minor: number, currency: string): string {
  return `${minorToDisplay(minor, currency)} ${currency.toUpperCase()}`;
}

/**
 * Deterministic batch reconciliation. Hash-join: index the ledger once, then a
 * single pass over events. O(E + L). Pure — all time/config comes via opts, so
 * it's fully unit-testable. Emits incidents; the caller persists them (upsert on
 * dedupe_key) so repeated runs never duplicate.
 */
export function reconcile(
  events: FinancialEvent[],
  ledgers: LedgerEntry[],
  opts: EngineOptions,
): EngineResult {
  const ws = opts.workspaceId;
  const policy = opts.amountPolicy ?? EXACT_POLICY;
  const incidents: NewIncident[] = [];
  const cleanEventIds: string[] = [];
  const incidentEventIds: string[] = [];

  // Index ledger by (type | normalized ref).
  const byKey = new Map<string, LedgerEntry[]>();
  for (const lg of ledgers) {
    const k = `${lg.entry_type}|${normRef(lg.external_ref)}`;
    const arr = byKey.get(k);
    if (arr) arr.push(lg);
    else byKey.set(k, [lg]);
  }

  // Rule 2 — duplicate ledger entries (independent of whether a Stripe event exists).
  for (const rows of byKey.values()) {
    if (rows.length <= 1) continue;
    const first = rows[0]!;
    incidents.push({
      type: "duplicate_ledger",
      severity: SEVERITY_BY_TYPE.duplicate_ledger,
      dedupe_key: dedupeKey.duplicateLedger(ws, first.entry_type, first.external_ref),
      financial_event_id: null,
      ledger_entry_id: first.id,
      subject_external_id: first.external_ref,
      evidence: {
        rule: "duplicate_ledger",
        external_ref: first.external_ref,
        entry_type: first.entry_type,
        count: rows.length,
        ledger_entry_ids: rows.map((r) => r.id),
        rows: rows.map((r) => ({
          id: r.id,
          amount_minor: r.amount_minor,
          currency: r.currency,
          occurred_at: r.occurred_at,
        })),
        message: `Reference ${first.external_ref} appears ${rows.length}x in the ledger.`,
      },
    });
  }

  // Timing guards for "missing" rules: flag only when both sides had a fair
  // chance to exist.
  const ledgerExists = ledgers.length > 0;
  const coverage = ledgers.reduce<number | null>((max, lg) => {
    const t = new Date(lg.occurred_at).getTime();
    return max === null || t > max ? t : max;
  }, null);
  const cutoff = opts.now.getTime() - opts.gracePeriodHours * 3_600_000;

  for (const ev of events) {
    if (!isSettled(ev)) continue;

    const matches = byKey.get(`${ev.event_type}|${normRef(ev.external_id)}`) ?? [];

    if (matches.length === 0) {
      if (!ledgerExists) continue; // guard 1: no ledger imported yet
      const occ = new Date(ev.occurred_at).getTime();
      if (occ > cutoff) continue; // guard 2: grace period
      if (coverage !== null && occ > coverage) continue; // guard 3: coverage watermark

      if (ev.event_type === "payment") {
        // Rule 1 — payment exists, no ledger entry.
        incidents.push({
          type: "payment_missing_ledger",
          severity: SEVERITY_BY_TYPE.payment_missing_ledger,
          dedupe_key: dedupeKey.paymentMissingLedger(ws, ev.external_id),
          financial_event_id: ev.id,
          ledger_entry_id: null,
          subject_external_id: ev.external_id,
          evidence: {
            rule: "payment_missing_ledger",
            stripe: sideOf(ev),
            ledger: null,
            message: `Stripe payment ${ev.external_id} (${displayAmount(ev.amount_minor, ev.currency)}) has no ledger entry.`,
          },
        });
      } else if (ev.event_type === "dispute") {
        // Rule 6 — a lost dispute the ledger never booked. Cash you no longer
        // have but still count.
        incidents.push({
          type: "missing_dispute",
          severity: SEVERITY_BY_TYPE.missing_dispute,
          dedupe_key: dedupeKey.missingDispute(ws, ev.external_id),
          financial_event_id: ev.id,
          ledger_entry_id: null,
          subject_external_id: ev.external_id,
          evidence: {
            rule: "missing_dispute",
            stripe: { ...sideOf(ev), disputed_charge: ev.parent_external_id },
            ledger: null,
            message: `Lost dispute ${ev.external_id} (${displayAmount(ev.amount_minor, ev.currency)}) has no ledger entry — the loss is unrecorded.`,
          },
        });
      } else {
        // Rule 3 — refund exists, no ledger refund.
        incidents.push({
          type: "missing_refund",
          severity: SEVERITY_BY_TYPE.missing_refund,
          dedupe_key: dedupeKey.missingRefund(ws, ev.external_id),
          financial_event_id: ev.id,
          ledger_entry_id: null,
          subject_external_id: ev.external_id,
          evidence: {
            rule: "missing_refund",
            stripe: { ...sideOf(ev), refunded_charge: ev.parent_external_id },
            ledger: null,
            message: `Stripe refund ${ev.external_id} (${displayAmount(ev.amount_minor, ev.currency)}) has no ledger refund entry.`,
          },
        });
      }
      incidentEventIds.push(ev.id);
      continue;
    }

    const lg = matches[0]!;
    if (normCurrency(lg.currency) !== normCurrency(ev.currency)) {
      // Rule 5 — currency mismatch (takes precedence; amounts not comparable).
      incidents.push({
        type: "currency_mismatch",
        severity: SEVERITY_BY_TYPE.currency_mismatch,
        dedupe_key: dedupeKey.currencyMismatch(ws, ev.event_type, ev.external_id),
        financial_event_id: ev.id,
        ledger_entry_id: lg.id,
        subject_external_id: ev.external_id,
        evidence: {
          rule: "currency_mismatch",
          stripe: sideOf(ev),
          ledger: ledgerSideOf(lg),
          message: `Currency differs for ${ev.external_id}: Stripe ${ev.currency.toUpperCase()} vs ledger ${lg.currency.toUpperCase()}.`,
        },
      });
      incidentEventIds.push(ev.id);
    } else {
      const cmp = amountsReconcile(ev, lg, policy);
      if (cmp.ok) {
        // Exact, or reconciled under fee-net / tolerance — treat as clean.
        cleanEventIds.push(ev.id);
      } else {
        // Rule 4 — amount mismatch.
        incidents.push({
          type: "amount_mismatch",
          severity: SEVERITY_BY_TYPE.amount_mismatch,
          dedupe_key: dedupeKey.amountMismatch(ws, ev.event_type, ev.external_id),
          financial_event_id: ev.id,
          ledger_entry_id: lg.id,
          subject_external_id: ev.external_id,
          evidence: {
            rule: "amount_mismatch",
            stripe: sideOf(ev),
            ledger: ledgerSideOf(lg),
            delta_minor: cmp.residualMinor,
            match_policy: { toleranceBps: policy.toleranceBps ?? 0, toleranceMinMinor: policy.toleranceMinMinor ?? 0, feeNet: !!policy.feeNet },
            message: `Amount differs for ${ev.external_id}: Stripe ${displayAmount(ev.amount_minor, ev.currency)} vs ledger ${displayAmount(lg.amount_minor, lg.currency)}.`,
          },
        });
        incidentEventIds.push(ev.id);
      }
    }
  }

  // Rule 7 — a subscription whose billing period ended with no charge.
  //
  // This is the one rule that isn't two-sided: there is nothing to match,
  // because the defect IS the absence. Every other rule compares two records;
  // this compares an expectation against silence.
  for (const sub of opts.subscriptions ?? []) {
    // Only a live subscription is owed a charge. Canceled/paused legitimately
    // stop billing; trialing legitimately bills nothing yet.
    if (sub.status !== "active" && sub.status !== "past_due") continue;
    if (!sub.current_period_end) continue;

    const periodEnd = new Date(sub.current_period_end).getTime();
    if (Number.isNaN(periodEnd)) continue;
    // Same grace as the other "missing" rules: a renewal that just came due
    // hasn't had a fair chance to arrive.
    if (periodEnd > cutoff) continue;

    const periodStart = sub.current_period_start ? new Date(sub.current_period_start).getTime() : 0;
    const charged = events.some(
      (e) =>
        e.subscription_id === sub.external_id &&
        e.event_type === "payment" &&
        isSettled(e) &&
        new Date(e.occurred_at).getTime() >= periodStart,
    );
    if (charged) continue;

    incidents.push({
      type: "missing_subscription_charge",
      severity: SEVERITY_BY_TYPE.missing_subscription_charge,
      dedupe_key: dedupeKey.missingSubscriptionCharge(ws, sub.external_id, sub.current_period_end),
      financial_event_id: null,
      ledger_entry_id: null,
      subject_external_id: sub.external_id,
      evidence: {
        rule: "missing_subscription_charge",
        subscription: {
          id: sub.id,
          external_id: sub.external_id,
          status: sub.status,
          interval: sub.interval,
          amount_minor: sub.amount_minor,
          currency: sub.currency,
          current_period_start: sub.current_period_start,
          current_period_end: sub.current_period_end,
        },
        expected_minor: sub.amount_minor,
        message: `Subscription ${sub.external_id} (${displayAmount(sub.amount_minor, sub.currency)}/${sub.interval ?? "period"}) is ${sub.status} but its period ended ${sub.current_period_end} with no charge — uncollected revenue.`,
      },
    });
  }

  return { incidents, cleanEventIds, incidentEventIds };
}

function sideOf(ev: FinancialEvent) {
  return {
    external_id: ev.external_id,
    amount_minor: ev.amount_minor,
    currency: ev.currency,
    occurred_at: ev.occurred_at,
    status: ev.status,
  };
}

function ledgerSideOf(lg: LedgerEntry) {
  return {
    id: lg.id,
    external_ref: lg.external_ref,
    amount_minor: lg.amount_minor,
    currency: lg.currency,
    occurred_at: lg.occurred_at,
    source_row_num: lg.source_row_num,
  };
}
