import { getDb } from "./db.js";

// Download a text object (the ledger CSV) from a Supabase Storage bucket.
export async function downloadText(bucket: string, path: string): Promise<string> {
  const { data, error } = await getDb().storage.from(bucket).download(path);
  if (error) throw new Error(`Storage download failed (${bucket}/${path}): ${error.message}`);
  if (!data) throw new Error(`Storage returned no data for ${bucket}/${path}`);
  return await data.text();
}
