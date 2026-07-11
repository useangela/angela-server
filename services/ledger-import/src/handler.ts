import { randomUUID } from "node:crypto";
import { getEnv, getDb, downloadText } from "@fin/shared";
import { parseLedgerCsv } from "./parse.js";

// In prod this is triggered by a Supabase Storage upload event; the event
// carries the bucket + object path. Locally the upload script POSTs the same shape.
export interface LedgerImportEvent {
  bucket: string;
  path: string;
}

export interface LedgerImportSummary {
  batch_id: string;
  filename: string;
  inserted: number;
  errors: { row: number; reason: string }[];
}

export async function handler(event: LedgerImportEvent): Promise<LedgerImportSummary> {
  const env = getEnv();
  const db = getDb();

  const text = await downloadText(event.bucket, event.path);
  const filename = event.path.split("/").pop() ?? event.path;
  const { rows, errors } = parseLedgerCsv(text);
  const batchId = randomUUID();

  if (rows.length > 0) {
    const payload = rows.map((r) => ({
      workspace_id: env.WORKSPACE_ID,
      external_ref: r.external_ref,
      entry_type: r.entry_type,
      amount_minor: r.amount_minor,
      currency: r.currency,
      occurred_at: r.occurred_at,
      import_batch_id: batchId,
      source_filename: filename,
      source_row_num: r.source_row_num,
    }));
    // Idempotent per (workspace, filename, row): re-importing the same file
    // overwrites its slots instead of duplicating.
    const up = await db
      .from("ledger_entries")
      .upsert(payload, { onConflict: "workspace_id,source_filename,source_row_num" });
    if (up.error) throw new Error(`ledger_entries upsert failed: ${up.error.message}`);
  }

  console.log(`[ledger-import] ${filename}: ${rows.length} rows imported, ${errors.length} rejected`);
  return { batch_id: batchId, filename, inserted: rows.length, errors };
}
