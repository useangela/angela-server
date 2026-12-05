// Upload a ledger CSV to the ledger bucket. The bucket's S3 notification hands
// it to the worker through SQS, exactly as in AWS (locally: the moto emulator
// from docker-compose).
//   Usage: pnpm --filter @angela/web upload-ledger [file.csv] [environment] [workspace_id]
// environment / workspace_id travel as object metadata (x-amz-meta-*); the
// worker defaults them to production / its own workspace.
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { need } from "./env.mts";

const file = resolve(process.cwd(), process.argv[2] ?? "../../fixtures/ledger-sample.csv");
const environment = process.argv[3] ?? "production";
const workspaceId = process.argv[4];
const bucket = need("LEDGER_BUCKET");
const s3 = new S3Client({
  region: process.env.AWS_REGION ?? "us-east-1",
  ...(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true } : {}),
});
const key = `uploads/${Date.now()}-${basename(file)}`;
await s3.send(
  new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: await readFile(file),
    ContentType: "text/csv",
    Metadata: { environment, ...(workspaceId ? { "workspace-id": workspaceId } : {}) },
  }),
);
console.log(`uploaded ${key} (environment=${environment}) -> s3://${bucket}; the worker imports it from the notification`);
