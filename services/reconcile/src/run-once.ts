// Run a single reconciliation pass and exit (bypasses the cron).
import { loadDotenv, log } from "@angela/shared";
import { handler } from "./handler.js";

loadDotenv();
// Optional args: [workspaceId] [environment] [triggerKey].
// Default workspace = env WORKSPACE_ID; default environment = "test";
// default trigger = "<hour bucket>:<environment>". Pass a triggerKey to force a fresh run.
const workspaceId = process.argv[2];
const environment = process.argv[3];
const triggerKey = process.argv[4];
const result = await handler({
  ...(workspaceId ? { workspaceId } : {}),
  ...(environment ? { environment } : {}),
  ...(triggerKey ? { triggerKey } : {}),
});
// handler() opened (and closed) its own run context; this line is outside it,
// so it names the service explicitly.
log.info("reconcile run-once finished", { service: "reconcile", result });
