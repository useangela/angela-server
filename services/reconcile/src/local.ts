// Local shim: stands in for the EventBridge cron. Schedules the SAME sweep the
// Lambda runs, and also runs once on startup for convenience.
import cron from "node-cron";
import { getEnv, loadDotenv } from "@fin/shared";
import { reconcileAll } from "./handler.js";

loadDotenv();
const env = getEnv();

if (!cron.validate(env.RECONCILE_CRON)) {
  throw new Error(`Invalid RECONCILE_CRON: ${env.RECONCILE_CRON}`);
}

// reconcileAll (not handler) — handler alone defaults to one workspace and the
// "test" environment, which would leave production silently unreconciled.
function sweep() {
  reconcileAll()
    .then((rs) => {
      const created = rs.reduce((n, r) => n + r.created, 0);
      console.log(`[reconcile] swept ${rs.length} workspace/env pair(s) -> +${created} new incident(s)`);
    })
    .catch((e) => console.error("[reconcile] sweep failed:", e));
}

console.log(`[reconcile] scheduled "${env.RECONCILE_CRON}"; running once on startup`);
sweep();

cron.schedule(env.RECONCILE_CRON, sweep);
