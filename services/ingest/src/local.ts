// Local shim: stands in for API Gateway. POST /v1/events → ingest handler.
import { createServer } from "node:http";
import { loadDotenv, getEnv } from "@fin/shared";
import { ingest } from "./handler.js";

loadDotenv();
const port = getEnv().INGEST_PORT;

const server = createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end("Method Not Allowed");
    return;
  }
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    try {
      const result = await ingest(req.headers.authorization, Buffer.concat(chunks).toString("utf8"));
      res.writeHead(result.statusCode, { "content-type": "application/json" }).end(JSON.stringify(result.body));
    } catch (err) {
      console.error("[ingest] handler threw:", err);
      res.writeHead(500).end(String(err));
    }
  });
});

server.listen(port, () => {
  console.log(`[ingest] listening on http://0.0.0.0:${port}/v1/events`);
});
