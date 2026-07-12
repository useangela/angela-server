import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "dotenv";

// Load the nearest .env by walking up from cwd. Used ONLY by local shims/scripts
// (tsx doesn't auto-load .env). In prod/Lambda and docker-compose, real env vars
// are already set and dotenv never overrides them.
export function loadDotenv(): string | null {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const p = join(dir, ".env");
    if (existsSync(p)) {
      config({ path: p });
      return p;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  config();
  return null;
}
