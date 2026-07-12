// Run a single reconciliation pass and exit (bypasses the cron).
import { loadDotenv } from "@fin/shared";
import { handler } from "./handler.js";

loadDotenv();
// Optional explicit trigger key (default: current hour bucket). Useful to force
// a fresh run past the per-hour idempotency guard.
const triggerKey = process.argv[2];
const result = await handler(triggerKey ? { triggerKey } : undefined);
console.log("[reconcile] result:", JSON.stringify(result, null, 2));
