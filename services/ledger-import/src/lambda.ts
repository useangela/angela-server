// API Gateway (HTTP API v2) entry for ledger-import. The ledger file lands in
// Supabase Storage (not S3), so in prod this endpoint is called by a Supabase
// webhook when a file is uploaded — it is not an S3 event source.
//
// Two payload shapes are accepted:
//   1. A Supabase Database Webhook on storage.objects INSERT:
//        { record: { bucket_id, name } }
//   2. A direct { bucket, path } — for manual re-imports and testing.
//
// NOTE: the exact Supabase webhook payload should be confirmed against the
// webhook you configure; shape (1) is the documented storage.objects row.
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import {
  log,
  runWithContext,
  contextFromHeaders,
  toFinError,
  errorBody,
  ValidationError,
} from "@fin/shared";
import { handler as importLedger } from "./handler.js";

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const headers = event.headers ?? {};
  const ctx = contextFromHeaders(headers, {
    service: "ledger-import",
    route: "/imports/ledger",
  });

  return runWithContext(ctx, async () => {
    const startedAt = Date.now();
    try {
      const rawBody =
        event.isBase64Encoded && event.body
          ? Buffer.from(event.body, "base64").toString("utf8")
          : event.body ?? "";

      const parsed = rawBody ? JSON.parse(rawBody) : {};
      const bucket: string | undefined = parsed.bucket ?? parsed.record?.bucket_id;
      const path: string | undefined = parsed.path ?? parsed.record?.name;

      if (!bucket || !path) {
        throw new ValidationError(
          "invalid_import_event",
          "expected { bucket, path } or a storage.objects webhook { record: { bucket_id, name } }",
          { has_bucket: Boolean(bucket), has_path: Boolean(path) },
        );
      }

      const summary = await importLedger({ bucket, path });
      log.info("http request", {
        method: "POST",
        status: 200,
        inserted: summary.inserted,
        errors: summary.errors.length,
        duration_ms: Date.now() - startedAt,
        request_id: ctx.request_id,
      });
      return {
        statusCode: 200,
        headers: { "content-type": "application/json", "x-request-id": ctx.request_id },
        body: JSON.stringify(summary),
      };
    } catch (err) {
      const fin = toFinError(err, { route: ctx.route });
      log[fin.httpStatus >= 500 ? "error" : "warn"]("ledger import failed", {
        err: fin,
        duration_ms: Date.now() - startedAt,
      });
      return {
        statusCode: fin.httpStatus,
        headers: { "content-type": "application/json", "x-request-id": ctx.request_id },
        body: JSON.stringify(errorBody(fin, ctx.request_id)),
      };
    }
  });
}
