import { createClient } from "@supabase/supabase-js";

// Server-only Supabase client (service-role key). This module must never be
// imported into a Client Component — the key stays on the server.
export function db() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (apps/web/.env.local)");
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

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
