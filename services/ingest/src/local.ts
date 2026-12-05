// Local shim: stands in for API Gateway. Three routes — /v1/events,
// /v1/client-events, /v1/deploys — path decides which handler runs.
import { createServer } from "node:http";
import {
  loadDotenv,
  getEnv,
  log,
  runWithContext,
  contextFromHeaders,
  toFinError,
  errorBody,
} from "@angela/shared";
import { ingest, ingestClientEvents, recordDeploy } from "./handler.js";

loadDotenv();
const port = getEnv().INGEST_PORT;

// CORS for the browser SDK (publishable-key client events come from the page).
// x-request-id is exposed so the browser SDK can surface it in its own errors,
// and accepted inbound so a caller's id becomes ours.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, x-request-id, traceparent",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-expose-headers": "x-request-id",
};

const server = createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS).end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405).end("Method Not Allowed");
    return;
  }
  const url = req.url ?? "";
  const route = url.startsWith("/v1/client-events")
    ? "/v1/client-events"
    : url.startsWith("/v1/deploys")
      ? "/v1/deploys"
      : "/v1/events";

  // Open the correlation context here, at the true edge, so even a crash while
  // reading the body is logged with the id we hand back to the caller. The
  // handler joins this context rather than minting a second id.
  const ctx = contextFromHeaders(req.headers, { service: "ingest", route });

  runWithContext(ctx, () => {
    const startedAt = Date.now();
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = Buffer.concat(chunks).toString("utf8");
        const result =
          route === "/v1/client-events"
            ? await ingestClientEvents(req.headers.authorization, body, req.headers)
            : route === "/v1/deploys"
              ? await recordDeploy(req.headers.authorization, body, req.headers)
              : await ingest(req.headers.authorization, body, req.headers);
        log.info("http request", {
          method: req.method,
          status: result.statusCode,
          duration_ms: Date.now() - startedAt,
          // The access line is where a search starts ("show me today's 5xx"), so
          // it has to carry the id that reaches the rest of the request. The
          // handler owns the id — it may have honoured an inbound one — so take
          // it back off the response rather than minting a second one here.
          request_id: result.headers["x-request-id"],
        });
        res
          .writeHead(result.statusCode, { "content-type": "application/json", ...CORS, ...result.headers })
          .end(JSON.stringify(result.body));
      } catch (err) {
        // The handler classifies everything it can; anything reaching here is
        // ours, and the caller still leaves with an id we can grep.
        const fin = toFinError(err, { route: ctx.route });
        log.error("handler threw", { err: fin, duration_ms: Date.now() - startedAt });
        res
          .writeHead(fin.httpStatus, {
            "content-type": "application/json",
            "x-request-id": ctx.request_id,
            ...CORS,
          })
          .end(JSON.stringify(errorBody(fin, ctx.request_id)));
      }
    });
  });
});

server.listen(port, () => {
  log.info("ingest listening", { service: "ingest", port, url: `http://0.0.0.0:${port}/v1/events` });
});
