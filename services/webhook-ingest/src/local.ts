// Local shim: stands in for API Gateway. Reads the raw HTTP body, builds an
// API Gateway v2 proxy event, and invokes the SAME handler that runs in Lambda.
import { createServer } from "node:http";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { getEnv, loadDotenv } from "@fin/shared";
import { handler } from "./handler.js";

loadDotenv();
const env = getEnv();

const server = createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end("Method Not Allowed");
    return;
  }
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers[k.toLowerCase()] = v;
      else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(",");
    }
    const event = {
      version: "2.0",
      routeKey: "POST /webhooks/stripe",
      rawPath: req.url ?? "/webhooks/stripe",
      headers,
      body: rawBody,
      isBase64Encoded: false,
    } as unknown as APIGatewayProxyEventV2;

    try {
      const result = await handler(event);
      if (typeof result === "string") {
        res.writeHead(200).end(result);
      } else {
        res
          .writeHead(result?.statusCode ?? 200, {
            "content-type": "application/json",
          })
          .end(typeof result?.body === "string" ? result.body : JSON.stringify(result?.body ?? {}));
      }
    } catch (err) {
      console.error("[webhook-ingest] handler threw:", err);
      res.writeHead(500).end(String(err));
    }
  });
});

server.listen(env.WEBHOOK_PORT, () => {
  console.log(`[webhook-ingest] listening on http://0.0.0.0:${env.WEBHOOK_PORT}/webhooks/stripe`);
});
