// Canonical types mirroring the Supabase schema (supabase/migrations/0001_init.sql).

export type FinancialEventType = "payment" | "refund" | "dispute";
export type FinancialEventStatus =
  | "pending"
  | "succeeded"
  | "failed"
  | "refunded"
  | "partially_refunded"
  | "canceled"
  // dispute lifecycle: only `lost` is settled money-out worth booking.
  | "needs_response"
  | "under_review"
  | "won"
  | "lost";
export type LedgerEntryType = "payment" | "refund" | "dispute";
export type SubscriptionStatus = "active" | "past_due" | "canceled" | "paused" | "trialing";
export type ReconciliationRunStatus = "running" | "succeeded" | "failed";
export type IncidentType =
  | "payment_missing_ledger"
  | "duplicate_ledger"
  | "missing_refund"
  | "amount_mismatch"
  | "currency_mismatch"
  | "missing_dispute"
  | "missing_subscription_charge";
export type IncidentSeverity = "low" | "medium" | "high" | "critical";
export type IncidentStatus = "open" | "resolved" | "reopened" | "ignored";
export type IncidentDisposition =
  | "unreviewed"
  | "true_positive"
  | "false_positive"
  | "duplicate"
  | "wont_fix";

export interface RawEvent {
  id: string;
  workspace_id: string;
  source: string;
  stripe_event_id: string;
  event_type: string;
  api_version: string | null;
  payload: unknown;
  received_at: string;
  created_at: string;
  updated_at: string;
}

export interface FinancialEvent {
  id: string;
  workspace_id: string;
  source: string;
  event_type: FinancialEventType;
  external_id: string;
  parent_external_id: string | null;
  amount_minor: number;
  fee_minor: number | null; // processor fee (minor units); null until ingest populates it
  currency: string;
  status: FinancialEventStatus;
  occurred_at: string;
  reconciled_at: string | null;
  raw_event_id: string | null;
  subscription_id: string | null; // the subscription this charge belongs to, if any
  created_at: string;
  updated_at: string;
}

/** A recurring billing container. Not money movement — the thing a charge is
 *  supposed to arrive in, which is what makes a missing charge detectable. */
export interface Subscription {
  id: string;
  workspace_id: string;
  environment: string;
  source: string;
  external_id: string;
  status: SubscriptionStatus;
  interval: string | null;
  amount_minor: number;
  currency: string;
  current_period_start: string | null;
  current_period_end: string | null;
  trace_id: string | null;
  occurred_at: string;
  created_at: string;
  updated_at: string;
}

export interface LedgerEntry {
  id: string;
  workspace_id: string;
  external_ref: string;
  entry_type: LedgerEntryType;
  amount_minor: number;
  currency: string;
  occurred_at: string;
  import_batch_id: string | null;
  source_filename: string | null;
  source_row_num: number | null;
  created_at: string;
  updated_at: string;
}

export interface Incident {
  id: string;
  workspace_id: string;
  type: IncidentType;
  severity: IncidentSeverity;
  status: IncidentStatus;
  financial_event_id: string | null;
  ledger_entry_id: string | null;
  subject_external_id: string | null;
  evidence: Record<string, unknown>;
  dedupe_key: string;
  first_run_id: string | null;
  last_seen_run_id: string | null;
  resolved_at: string | null;
  disposition: IncidentDisposition;
  disposed_by: string | null;
  disposed_at: string | null;
  disposition_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReconciliationRun {
  id: string;
  workspace_id: string;
  status: ReconciliationRunStatus;
  window_start: string | null;
  window_end: string | null;
  started_at: string;
  finished_at: string | null;
  financial_events_scanned: number;
  ledger_entries_scanned: number;
  incidents_created: number;
  incidents_reopened: number;
  incidents_resolved: number;
  error_message: string | null;
  trigger_key: string | null;
  created_at: string;
  updated_at: string;
}

// SQS message: webhook-ingest -> normalize-queue. Small; points at the durable
// raw_events row (payload lives in Postgres, not the message).
export interface NormalizeMessageV1 {
  schema_version: 1;
  type: "stripe.event.received";
  workspace_id: string;
  raw_event_id: string;
  stripe_event_id: string;
  stripe_event_type: string;
  received_at: string;
  idempotency_key: string;
  /** Derived from Stripe's livemode: "production" | "test". Keeps live and test
   *  webhook traffic in separate environments. Optional for in-flight messages
   *  enqueued before this field existed (they fall back to "test"). */
  environment?: string;
}
