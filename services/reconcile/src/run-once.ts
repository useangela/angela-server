// Run a single reconciliation pass and exit (bypasses the cron).
import { loadDotenv } from "@fin/shared";
import { handler } from "./handler.js";

loadDotenv();
// Optional args: [workspaceId] [triggerKey]. Default workspace = env WORKSPACE_ID;
// default trigger = current hour bucket. Pass a triggerKey to force a fresh run.
const workspaceId = process.argv[2];
const triggerKey = process.argv[3];
const result = await handler({
  ...(workspaceId ? { workspaceId } : {}),
  ...(triggerKey ? { triggerKey } : {}),
});
console.log("[reconcile] result:", JSON.stringify(result, null, 2));
