// Local shim: stands in for the EventBridge daily schedule.
import cron from "node-cron";
import { getEnv, loadDotenv, log, toFinError, InternalError } from "@angela/shared";
import { handler } from "./handler.js";

loadDotenv();
const env = getEnv();

if (!cron.validate(env.REPORT_CRON)) {
  throw new InternalError("config_error", `Invalid REPORT_CRON: ${env.REPORT_CRON}`, {
    cron: env.REPORT_CRON,
  });
}

log.info('daily-report scheduled (run "pnpm --filter @angela/daily-report once" to send now)', {
  service: "daily-report",
  cron: env.REPORT_CRON,
});
cron.schedule(env.REPORT_CRON, () => {
  handler().catch((e) => log.error("scheduled run failed", { service: "daily-report", err: toFinError(e) }));
});
