import { getDb } from "./db.js";
import { TransientError, InternalError } from "./errors.js";

// Download a text object (the ledger CSV) from a Supabase Storage bucket.
export async function downloadText(bucket: string, path: string): Promise<string> {
  const { data, error } = await getDb().storage.from(bucket).download(path);
  // Object storage being unreachable is transient; retrying the import is the
  // right move (the upsert is idempotent per file+row).
  if (error) {
    throw new TransientError("upstream_unavailable", "Storage download failed", {
      upstream: "storage",
      bucket,
      path,
      reason: error.message,
    });
  }
  if (!data) {
    throw new InternalError("invariant_violation", "Storage returned no data and no error", {
      upstream: "storage",
      bucket,
      path,
    });
  }
  return await data.text();
}
