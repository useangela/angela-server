// Local shim: stands in for the EventBridge cron. Schedules the SAME handler
// Lambda runs, and also runs once on startup for convenience.
import cron from "node-cron";
import { getEnv, loadDotenv } from "@fin/shared";
import { handler } from "./handler.js";

loadDotenv();
const env = getEnv();

if (!cron.validate(env.RECONCILE_CRON)) {
  throw new Error(`Invalid RECONCILE_CRON: ${env.RECONCILE_CRON}`);
}

console.log(`[reconcile] scheduled "${env.RECONCILE_CRON}"; running once on startup`);
handler().catch((e) => console.error("[reconcile] startup run failed:", e));

cron.schedule(env.RECONCILE_CRON, () => {
  handler().catch((e) => console.error("[reconcile] scheduled run failed:", e));
});
