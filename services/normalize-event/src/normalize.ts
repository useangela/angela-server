import type { FinancialEventStatus, FinancialEventType } from "@angela/shared";

export interface CanonicalRow {
  event_type: FinancialEventType;
  external_id: string;
  parent_external_id: string | null;
  amount_minor: number;
  currency: string;
  status: FinancialEventStatus;
  occurred_at: string; // ISO8601
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type StripeObject = any;

const toIso = (unixSeconds: number | null | undefined): string =>
  new Date((unixSeconds ?? 0) * 1000).toISOString();

function chargeStatus(obj: StripeObject): FinancialEventStatus {
  if (obj.refunded === true) return "refunded";
  if ((obj.amount_refunded ?? 0) > 0) return "partially_refunded";
  switch (obj.status) {
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

function piStatus(status: string | undefined): FinancialEventStatus {
  switch (status) {
    case "succeeded":
      return "succeeded";
    case "canceled":
      return "canceled";
    default:
      return "pending";
  }
}

function refundStatus(status: string | undefined): FinancialEventStatus {
  switch (status) {
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "canceled":
      return "canceled";
    default:
      return "pending";
  }
}

// Map a Stripe event payload -> canonical financial_events row, or null if the
// event isn't one we reconcile. Payments canonicalize on the CHARGE id so
// refunds link back via parent_external_id and the ledger matches on one id.
// Amounts are already integer minor units in Stripe; kept positive, direction
// carried by event_type.
export function normalizeStripeEvent(payload: StripeObject): CanonicalRow | null {
  const obj = payload?.data?.object;
  if (!obj || typeof obj !== "object") return null;

  switch (obj.object) {
    case "charge":
      return {
        event_type: "payment",
        external_id: obj.id,
        parent_external_id: null,
        amount_minor: obj.amount ?? 0,
        currency: String(obj.currency ?? "").toLowerCase(),
        status: chargeStatus(obj),
        occurred_at: toIso(obj.created),
      };
    case "payment_intent": {
      const charge = typeof obj.latest_charge === "string" ? obj.latest_charge : null;
      return {
        event_type: "payment",
        external_id: charge ?? obj.id,
        parent_external_id: null,
        amount_minor: obj.amount_received ?? obj.amount ?? 0,
        currency: String(obj.currency ?? "").toLowerCase(),
        status: piStatus(obj.status),
        occurred_at: toIso(obj.created),
      };
    }
    case "refund": {
      const parent =
        typeof obj.charge === "string"
          ? obj.charge
          : typeof obj.payment_intent === "string"
            ? obj.payment_intent
            : null;
      return {
        event_type: "refund",
        external_id: obj.id,
        parent_external_id: parent,
        amount_minor: obj.amount ?? 0,
        currency: String(obj.currency ?? "").toLowerCase(),
        status: refundStatus(obj.status),
        occurred_at: toIso(obj.created),
      };
    }
    default:
      return null;
  }
}
