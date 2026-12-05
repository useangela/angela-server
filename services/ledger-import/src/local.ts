// Local shim: stands in for the S3 ObjectCreated event. Accepts a POST
// { bucket, path } and invokes the SAME handler the S3 trigger would (the file
// lives in local MinIO; upload-ledger.ts puts it there first).
import { createServer } from "node:http";
import { getEnv, loadDotenv, log, toFinError, errorBody, ValidationError, currentRequestId } from "@angela/shared";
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
        const err = new ValidationError("invalid_json", "bucket and path are required");
        log.warn("import rejected", { service: "ledger-import", err });
        res.writeHead(err.httpStatus, { "content-type": "application/json" }).end(
          JSON.stringify(errorBody(err)),
        );
        return;
      }
      // handler() opens its own import_… correlation id and logs the summary.
      const summary = await handler({ bucket: body.bucket, path: body.path });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(summary));
    } catch (err) {
      const fin = toFinError(err);
      log.error("handler threw", { service: "ledger-import", err: fin });
      res
        .writeHead(fin.httpStatus, { "content-type": "application/json" })
        .end(JSON.stringify(errorBody(fin, currentRequestId())));
    }
  });
});

server.listen(env.LEDGER_IMPORT_PORT, () => {
  log.info("ledger-import listening", {
    service: "ledger-import",
    port: env.LEDGER_IMPORT_PORT,
    url: `http://0.0.0.0:${env.LEDGER_IMPORT_PORT}/import`,
  });
});
