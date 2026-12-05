// Generate + deliver the report once, then exit. Optional arg: a workspace id.
import { loadDotenv, log } from "@angela/shared";
import { handler } from "./handler.js";

loadDotenv();
const workspaceId = process.argv[2];
const result = await handler(workspaceId ? { workspaceId } : undefined);
log.info("daily-report run-once finished", { service: "daily-report", result });
