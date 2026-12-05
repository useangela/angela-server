// Generate + store an ingest API key for a workspace, print the plaintext once.
// Usage: pnpm tsx scripts/gen-key.ts <workspace_id> [test|live]
import { loadDotenv, getDb, generateApiKey } from "@angela/shared";

loadDotenv();
const wsId = process.argv[2];
const env = process.argv[3] === "live" ? "live" : "test";
if (!wsId) {
  console.error("usage: gen-key.ts <workspace_id> [test|live]");
  process.exit(1);
}
const { key, prefix, hash, masked } = generateApiKey(env);
const db = getDb();
const { error } = await db.from("api_keys").insert({
  workspace_id: wsId,
  environment: env,
  name: "cli",
  key_prefix: prefix,
  key_hash: hash,
  masked_display: masked,
});
if (error) {
  console.error(error.message);
  process.exit(1);
}
console.log(key);
