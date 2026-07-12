// Local shim: stands in for the Supabase Storage upload event. Accepts a POST
// { bucket, path } and invokes the SAME handler the storage trigger would.
import { createServer } from "node:http";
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
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (!body.bucket || !body.path) {
        res.writeHead(400, { "content-type": "application/json" }).end(
          JSON.stringify({ error: "bucket and path are required" }),
        );
        return;
      }
      const summary = await handler({ bucket: body.bucket, path: body.path });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(summary));
    } catch (err) {
      console.error("[ledger-import] handler threw:", err);
      res.writeHead(500).end(String(err));
    }
  });
});

server.listen(env.LEDGER_IMPORT_PORT, () => {
  console.log(`[ledger-import] listening on http://0.0.0.0:${env.LEDGER_IMPORT_PORT}/import`);
});
