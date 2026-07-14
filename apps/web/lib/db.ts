// Shared types for the dashboard (mirrors the Supabase schema).

export type IncidentType =
  | "payment_missing_ledger"
  | "duplicate_ledger"
  | "missing_refund"
  | "amount_mismatch"
  | "currency_mismatch";

export type IncidentDisposition =
  | "unreviewed"
  | "true_positive"
  | "false_positive"
  | "duplicate"
  | "wont_fix";

export interface Incident {
  id: string;
  type: IncidentType;
  severity: "low" | "medium" | "high" | "critical";
  status: "open" | "resolved" | "reopened" | "ignored";
  subject_external_id: string | null;
  evidence: { message?: string } & Record<string, unknown>;
  disposition: IncidentDisposition;
  created_at: string;
}

export interface FinancialEvent {
  id: string;
  event_type: "payment" | "refund";
  external_id: string;
  parent_external_id: string | null;
  amount_minor: number;
  currency: string;
  status: string;
  occurred_at: string;
  reconciled_at: string | null;
}

export interface LedgerEntry {
  id: string;
  external_ref: string;
  entry_type: "payment" | "refund";
  amount_minor: number;
  currency: string;
  occurred_at: string;
  source_row_num: number | null;
}

export interface ReconciliationRun {
  id: string;
  status: string;
  financial_events_scanned: number;
  ledger_entries_scanned: number;
  incidents_created: number;
  incidents_resolved: number;
  started_at: string;
  finished_at: string | null;
}
