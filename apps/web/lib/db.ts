// Shared types for the dashboard (mirrors the Supabase schema).

export type IncidentType =
  | "payment_missing_ledger"
  | "duplicate_ledger"
  | "missing_refund"
  | "amount_mismatch"
  | "currency_mismatch";

export interface Incident {
  id: string;
  type: IncidentType;
  severity: "low" | "medium" | "high" | "critical";
  status: "open" | "resolved" | "reopened" | "ignored";
  subject_external_id: string | null;
  evidence: { message?: string } & Record<string, unknown>;
  created_at: string;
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
