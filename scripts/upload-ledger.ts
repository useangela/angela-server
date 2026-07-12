// Upload a local CSV to Supabase Storage, then trigger ledger-import.
// Usage: pnpm tsx scripts/upload-ledger.ts [path/to/ledger.csv]
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { getDb, getEnv, loadDotenv } from "@fin/shared";

loadDotenv();
const file = process.argv[2] ?? "fixtures/ledger-sample.csv";
const env = getEnv();
const db = getDb();
const filename = basename(file);

const content = await readFile(file);
const upload = await db.storage
  .from(env.LEDGER_BUCKET)
  .upload(filename, content, { contentType: "text/csv", upsert: true });
if (upload.error) {
  console.error("upload failed:", upload.error.message);
  process.exit(1);
}
console.log(`uploaded ${filename} -> ${env.LEDGER_BUCKET}`);

const res = await fetch(`http://127.0.0.1:${env.LEDGER_IMPORT_PORT}/import`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ bucket: env.LEDGER_BUCKET, path: filename }),
});
console.log("import result:", await res.text());
