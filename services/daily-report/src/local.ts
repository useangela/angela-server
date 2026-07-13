// Local shim: stands in for the EventBridge daily schedule.
import cron from "node-cron";
import { getEnv, loadDotenv } from "@fin/shared";
import { handler } from "./handler.js";

loadDotenv();
const env = getEnv();

if (!cron.validate(env.REPORT_CRON)) {
  throw new Error(`Invalid REPORT_CRON: ${env.REPORT_CRON}`);
}

console.log(`[daily-report] scheduled "${env.REPORT_CRON}" (run "pnpm --filter @fin/daily-report once" to send now)`);
cron.schedule(env.REPORT_CRON, () => {
  handler().catch((e) => console.error("[daily-report] scheduled run failed:", e));
});
