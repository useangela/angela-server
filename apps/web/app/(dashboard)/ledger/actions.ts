"use server";

import { redirect } from "next/navigation";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  getUser,
  getActiveWorkspace,
  getActiveEnvironment,
  getMyRole,
  canDispose,
} from "@/lib/workspace";

// One S3 client. In prod the Lambda's role (granted by the SST bucket link)
// supplies credentials + AWS_REGION; locally, set S3_ENDPOINT to point at MinIO.
let client: S3Client | undefined;
function s3(): S3Client {
  if (!client) {
    client = new S3Client({
      region: process.env.AWS_REGION ?? "eu-west-1",
      ...(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true } : {}),
    });
  }
  return client;
}

const MAX_BYTES = 10 * 1024 * 1024; // matches next.config serverActions bodySizeLimit
const err = (msg: string) => redirect(`/ledger?error=${encodeURIComponent(msg)}`);

export async function uploadLedger(formData: FormData) {
  const user = await getUser();
  if (!user) redirect("/login");
  const ws = await getActiveWorkspace();
  if (!ws) redirect("/onboarding");
  // Server-side gate: hiding the button is a hint, this is the enforcement.
  if (!canDispose(await getMyRole(ws.id))) err("You don't have permission to upload a ledger.");

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) err("Choose a CSV file to upload.");
  const f = file as File;
  if (!f.name.toLowerCase().endsWith(".csv")) err("Only .csv files are supported.");
  if (f.size > MAX_BYTES) err("That file is larger than 10 MB.");

  const bucket = process.env.LEDGER_BUCKET;
  if (!bucket) err("Ledger uploads aren't configured for this deployment.");

  const environment = await getActiveEnvironment(ws.id);
  // Namespace the key by workspace so two tenants' identically-named files never
  // collide in the bucket. ledger-import keys rows on the basename, so keeping
  // the original filename means re-uploading it replaces its earlier rows.
  const safeName = f.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const key = `${ws.id}/${safeName}`;

  try {
    await s3().send(
      new PutObjectCommand({
        Bucket: bucket!,
        Key: key,
        Body: Buffer.from(await f.arrayBuffer()),
        ContentType: "text/csv",
        // The import reads these: workspace-id lands the rows in THIS tenant, and
        // environment matches whatever the user is currently viewing.
        Metadata: { environment, "workspace-id": ws.id },
      }),
    );
  } catch {
    err("Upload failed — please try again.");
  }

  // Import runs asynchronously off the S3 event; a unique param so the modal's
  // close-on-success fires every time.
  redirect(`/ledger?uploaded=${Date.now()}`);
}
