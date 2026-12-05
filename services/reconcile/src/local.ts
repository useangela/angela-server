// Local shim: stands in for the EventBridge cron. Schedules the SAME sweep the
// Lambda runs, and also runs once on startup for convenience.
import cron from "node-cron";
import { getEnv, loadDotenv, log, toFinError, InternalError } from "@angela/shared";
import { reconcileAll } from "./handler.js";

loadDotenv();
const env = getEnv();

if (!cron.validate(env.RECONCILE_CRON)) {
  throw new InternalError("config_error", `Invalid RECONCILE_CRON: ${env.RECONCILE_CRON}`, {
    cron: env.RECONCILE_CRON,
  });
}

// reconcileAll (not handler) — handler alone defaults to one workspace and the
// "test" environment, which would leave production silently unreconciled.
// It opens its own sweep correlation id and logs its own summary.
function sweep() {
  reconcileAll().catch((e) =>
    log.error("sweep failed", { service: "reconcile", err: toFinError(e) }),
  );
}

log.info("reconcile scheduled; running once on startup", {
  service: "reconcile",
  cron: env.RECONCILE_CRON,
});
sweep();

cron.schedule(env.RECONCILE_CRON, sweep);
