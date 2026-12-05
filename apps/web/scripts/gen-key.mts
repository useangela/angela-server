// Generate + store an ingest API key for a workspace; prints the plaintext once.
// Usage: pnpm --filter @angela/web gen-key <workspace_id> [test|live] [--publishable]
import { adminDb } from "./env.mts";
import { generateApiKey } from "../lib/keys.ts";

const args = process.argv.slice(2);
const publishable = args.includes("--publishable");
const [wsId, envArg] = args.filter((a) => !a.startsWith("--"));
if (!wsId) {
  console.error("usage: gen-key <workspace_id> [test|live] [--publishable]");
  process.exit(1);
}
const env = envArg === "live" ? "live" : "test";
const kind = publishable ? "publishable" : "secret";
const { key, prefix, hash, masked } = generateApiKey(env, kind);
const { error } = await adminDb().from("api_keys").insert({
  workspace_id: wsId,
  environment: env,
  name: publishable ? "browser" : "cli",
  kind,
  key_prefix: prefix,
  key_hash: hash,
  masked_display: masked,
});
if (error) {
  console.error(error.message);
  process.exit(1);
}
console.log(key);
