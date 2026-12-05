import { randomUUID } from "node:crypto";
import {
  getEnv,
  getDb,
  downloadText,
  cleanEnvironment,
  log,
  newId,
  runWithContext,
  addContext,
  fromPostgrestError,
} from "@angela/shared";
import { parseLedgerCsv } from "./parse.js";

// In prod this is triggered by an S3 ObjectCreated event (see lambda.ts); the event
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
  // One import = one unit of work = one correlation id, same as a request.
  return runWithContext(
    { request_id: newId("import"), service: "ledger-import", bucket: event.bucket, path: event.path },
    () => runImport(event),
  );
}

async function runImport(event: LedgerImportEvent): Promise<LedgerImportSummary> {
  const env = getEnv();
  const db = getDb();
  const startedAt = Date.now();

  const { text, metadata } = await downloadText(event.bucket, event.path);
  const filename = event.path.split("/").pop() ?? event.path;
  // The uploader tags the file via S3 object metadata (x-amz-meta-*). The web
  // dashboard sets both; the local script and a direct drop may set neither.
  //   - environment: a plain upload defaults to production, so a live Stripe
  //     charge reconciles against a straight ledger drop out of the box.
  //   - workspace-id: the uploading workspace (the app is multi-tenant); falls
  //     back to the deployment's WORKSPACE_ID for single-tenant/direct uploads.
  const environment = cleanEnvironment(metadata.environment) ?? "production";
  const workspaceId = isUuid(metadata["workspace-id"]) ? metadata["workspace-id"] : env.WORKSPACE_ID;
  const { rows, errors } = parseLedgerCsv(text);
  const batchId = randomUUID();
  addContext({ workspace_id: workspaceId, environment, batch_id: batchId, filename });

  if (rows.length > 0) {
    const payload = rows.map((r) => ({
      workspace_id: workspaceId,
      environment,
      external_ref: r.external_ref,
      entry_type: r.entry_type,
      amount_minor: r.amount_minor,
      currency: r.currency,
      occurred_at: r.occurred_at,
      import_batch_id: batchId,
      source_filename: filename,
      source_row_num: r.source_row_num,
    }));
    // Idempotent per (workspace, environment, filename, row): re-importing the
    // same file overwrites its slots instead of duplicating — and the same
    // filename in two environments stays two distinct sets of rows.
    const up = await db
      .from("ledger_entries")
      .upsert(payload, { onConflict: "workspace_id,source_filename,source_row_num,environment" });
    if (up.error) {
      throw fromPostgrestError(up.error, {
        workspace_id: workspaceId,
        table: "ledger_entries",
        batch_id: batchId,
        filename,
        rows: payload.length,
      });
    }
  }

  // Rejected rows are the caller's data problem, and each one is a ledger line
  // that will never match — worth a line of its own, not just a count.
  for (const e of errors) {
    log.warn("ledger row rejected", { code: "invalid_ledger_row", row: e.row, reason: e.reason });
  }
  log.info("ledger import complete", {
    inserted: rows.length,
    rejected: errors.length,
    duration_ms: Date.now() - startedAt,
  });
  return { batch_id: batchId, filename, inserted: rows.length, errors };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v: string | undefined): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}
