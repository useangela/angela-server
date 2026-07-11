// Run a single reconciliation pass and exit (bypasses the cron).
import { handler } from "./handler.js";

const result = await handler();
console.log("[reconcile] result:", JSON.stringify(result, null, 2));
