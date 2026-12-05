// Upload a local CSV to the ledger S3 bucket (MinIO locally), then trigger the
// local ledger-import runner.
//   Usage: pnpm tsx scripts/upload-ledger.ts [file.csv] [environment]
// The environment is stamped as S3 object metadata (x-amz-meta-environment);
// ledger-import reads it and defaults to production when absent.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { S3Client, PutObjectCommand, CreateBucketCommand } from "@aws-sdk/client-s3";
import { getEnv, loadDotenv } from "@angela/shared";

loadDotenv();
const file = process.argv[2] ?? "fixtures/ledger-sample.csv";
const environment = process.argv[3] ?? "production";
const env = getEnv();
const filename = basename(file);

const s3 = new S3Client({
  region: env.AWS_REGION,
  ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}),
});

// MinIO doesn't auto-create buckets; make sure it's there (no-op if it exists).
try {
  await s3.send(new CreateBucketCommand({ Bucket: env.LEDGER_BUCKET }));
} catch (err) {
  const name = (err as { name?: string }).name;
  if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw err;
}

await s3.send(
  new PutObjectCommand({
    Bucket: env.LEDGER_BUCKET,
    Key: filename,
    Body: await readFile(file),
    ContentType: "text/csv",
    Metadata: { environment },
  }),
);
console.log(`uploaded ${filename} (environment=${environment}) -> ${env.LEDGER_BUCKET}`);

const res = await fetch(`http://127.0.0.1:${env.LEDGER_IMPORT_PORT}/import`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ bucket: env.LEDGER_BUCKET, path: filename }),
});
console.log("import result:", await res.text());
