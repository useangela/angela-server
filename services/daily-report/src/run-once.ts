// Generate + deliver the report once, then exit. Optional arg: a workspace id.
import { loadDotenv } from "@fin/shared";
import { handler } from "./handler.js";

loadDotenv();
const workspaceId = process.argv[2];
const result = await handler(workspaceId ? { workspaceId } : undefined);
console.log("[daily-report] result:", JSON.stringify(result, null, 2));
