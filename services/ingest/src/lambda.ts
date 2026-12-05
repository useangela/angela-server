// API Gateway (HTTP API v2) entry for the ingest service — the prod counterpart
// of local.ts. Same three routes, same routing rule (path decides SDK events
// vs browser client events vs deploy markers), same correlation-id handling:
// the handler owns the id, and the access line + any top-level catch reuse it
// rather than minting a second one.
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import {
  log,
  runWithContext,
  contextFromHeaders,
  toFinError,
  errorBody,
} from "@angela/shared";
import { ingest, ingestClientEvents, recordDeploy } from "./handler.js";

// Exposed so the browser SDK can read our id back off its own error responses.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "x-request-id",
};

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const path = event.rawPath || event.requestContext?.http?.path || "";
  const route = path.startsWith("/v1/client-events")
    ? "/v1/client-events"
    : path.startsWith("/v1/deploys")
      ? "/v1/deploys"
      : "/v1/events";

  const headers = event.headers ?? {};
  const rawBody =
    event.isBase64Encoded && event.body
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body ?? "";

  // Open the context at the true edge so a crash before the handler runs is
  // still logged with the id we hand back. The handler joins this context.
  const ctx = contextFromHeaders(headers, { service: "ingest", route });

  return runWithContext(ctx, async () => {
    const startedAt = Date.now();
    try {
      const result =
        route === "/v1/client-events"
          ? await ingestClientEvents(headers.authorization, rawBody, headers)
          : route === "/v1/deploys"
            ? await recordDeploy(headers.authorization, rawBody, headers)
            : await ingest(headers.authorization, rawBody, headers);
      log.info("http request", {
        method: "POST",
        status: result.statusCode,
        duration_ms: Date.now() - startedAt,
        request_id: result.headers["x-request-id"],
      });
      return {
        statusCode: result.statusCode,
        headers: { "content-type": "application/json", ...CORS, ...result.headers },
        body: JSON.stringify(result.body),
      };
    } catch (err) {
      // Anything reaching here is ours; the caller still leaves with a
      // greppable id.
      const fin = toFinError(err, { route: ctx.route });
      log.error("handler threw", { err: fin, duration_ms: Date.now() - startedAt });
      return {
        statusCode: fin.httpStatus,
        headers: { "content-type": "application/json", "x-request-id": ctx.request_id, ...CORS },
        body: JSON.stringify(errorBody(fin, ctx.request_id)),
      };
    }
  });
}
