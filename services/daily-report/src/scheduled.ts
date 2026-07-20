// EventBridge cron entry. Calls the report handler with no trigger, so it runs
// for every active workspace. Explicit wrapper (rather than pointing the cron at
// handler() directly) so the EventBridge event object is never mistaken for a
// { workspaceId } trigger.
import { handler as dailyReport } from "./handler.js";

export async function handler(): Promise<void> {
  await dailyReport();
}
