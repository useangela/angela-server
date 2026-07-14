// Local shim: stands in for API Gateway. POST /v1/events → ingest handler.
import { createServer } from "node:http";
import { loadDotenv, getEnv } from "@fin/shared";
import { ingest, ingestClientEvents } from "./handler.js";

loadDotenv();
const port = getEnv().INGEST_PORT;

// CORS for the browser SDK (publishable-key client events come from the page).
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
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
  const isClient = (req.url ?? "").startsWith("/v1/client-events");
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    try {
      const body = Buffer.concat(chunks).toString("utf8");
      const result = isClient
        ? await ingestClientEvents(req.headers.authorization, body)
        : await ingest(req.headers.authorization, body);
      res
        .writeHead(result.statusCode, { "content-type": "application/json", ...CORS })
        .end(JSON.stringify(result.body));
    } catch (err) {
      console.error("[ingest] handler threw:", err);
      res.writeHead(500, CORS).end(String(err));
    }
  });
});

server.listen(port, () => {
  console.log(`[ingest] listening on http://0.0.0.0:${port}/v1/events`);
});
