// S3 event-source entry for ledger-import. In prod an S3 bucket triggers this
// Lambda natively when a ledger CSV is uploaded — no webhook. Each record maps
// to the handler's { bucket, path }; the handler opens its own import_… context.
import type { S3Event } from "aws-lambda";
import { log, toFinError } from "@angela/shared";
import { handler as importLedger } from "./handler.js";

export async function handler(event: S3Event): Promise<void> {
  for (const record of event.Records) {
    const bucket = record.s3.bucket.name;
    // S3 object keys arrive URL-encoded (spaces as "+"); decode to the real key.
    const path = decodeURIComponent(record.s3.object.key.replace(/\+/g, " "));
    try {
      await importLedger({ bucket, path });
    } catch (err) {
      // One bad file must not sink the batch; a transient failure re-drives via
      // S3's retry/DLQ. Logged with the import's own classified error.
      log.error("ledger import failed", { err: toFinError(err, { bucket, path }) });
      throw err; // let S3 retry transient failures (import is idempotent per row)
    }
  }
}
