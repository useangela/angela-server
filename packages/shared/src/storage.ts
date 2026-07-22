import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getEnv } from "./env.js";
import { TransientError, InternalError } from "./errors.js";

// One S3 client. Locally S3_ENDPOINT points at MinIO (forcePathStyle for its
// path-style URLs); in prod it's unset and the SDK uses real AWS S3. Region and
// credentials come from the standard AWS_* env (the Lambda runtime provides them
// in prod). Mirrors the SQS client's local/prod split in sqs.ts.
let client: S3Client | undefined;
function s3(): S3Client {
  if (!client) {
    const env = getEnv();
    client = new S3Client({
      region: env.AWS_REGION,
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}),
    });
  }
  return client;
}

// Download a text object (the ledger CSV) from an S3 bucket, plus its user
// metadata (x-amz-meta-*). The AWS SDK lowercases metadata keys. Metadata is how
// the uploader tags the file's environment — the S3 key stays a plain filename.
export async function downloadText(
  bucket: string,
  path: string,
): Promise<{ text: string; metadata: Record<string, string> }> {
  let res;
  try {
    res = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: path }));
  } catch (err) {
    // S3 unreachable / throttled is transient; retrying the import is safe — the
    // row upsert is idempotent per file+row.
    throw new TransientError("upstream_unavailable", "S3 download failed", {
      upstream: "s3",
      bucket,
      path,
      reason: (err as Error).message,
    });
  }
  if (!res.Body) {
    throw new InternalError("invariant_violation", "S3 returned no body and no error", {
      upstream: "s3",
      bucket,
      path,
    });
  }
  return { text: await res.Body.transformToString(), metadata: res.Metadata ?? {} };
}
