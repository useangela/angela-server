// Generate + store a PUBLISHABLE ingest key (for the browser SDK). Prints plaintext.
// Usage: pnpm tsx scripts/gen-pk.ts <workspace_id> [test|live]
import { loadDotenv, getDb, generateApiKey } from "@angela/shared";

loadDotenv();
const wsId = process.argv[2];
const env = process.argv[3] === "live" ? "live" : "test";
if (!wsId) {
  console.error("usage: gen-pk.ts <workspace_id> [test|live]");
  process.exit(1);
}
const { key, prefix, hash, masked } = generateApiKey(env, "publishable");
const db = getDb();
const { error } = await db.from("api_keys").insert({
  workspace_id: wsId,
  environment: env,
  name: "browser",
  kind: "publishable",
  key_prefix: prefix,
  key_hash: hash,
  masked_display: masked,
});
if (error) {
  console.error(error.message);
  process.exit(1);
}
console.log(key);
