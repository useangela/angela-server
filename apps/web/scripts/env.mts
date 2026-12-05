// Dev scripts read the dashboard's own environment: apps/web/.env.local, then
// the repo's .env. Variables already set in the shell win.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

for (const file of [resolve(import.meta.dirname, "../.env.local"), resolve(import.meta.dirname, "../../../.env")]) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    const [, key, raw] = m;
    process.env[key!] ??= raw!.replace(/^(['"])(.*)\1$/, "$2");
  }
}

export function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`missing ${name} (set it in apps/web/.env.local)`);
    process.exit(1);
  }
  return v;
}

/** A service-role Supabase client: bypasses RLS, local scripts only. */
export function adminDb() {
  return createClient(need("SUPABASE_URL"), need("SUPABASE_SECRET_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
