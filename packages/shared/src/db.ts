import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { assertEnv } from "./env.js";

let cached: SupabaseClient | undefined;

// Server-side Supabase client using the service-role key. Never expose this to
// a browser — it bypasses RLS. v1 has no RLS anyway (single workspace).
export function getDb(): SupabaseClient {
  if (cached) return cached;
  const env = assertEnv(["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]);
  cached = createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}
