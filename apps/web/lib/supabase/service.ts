import { createClient } from "@supabase/supabase-js";

// Service-role client (bypasses RLS). Server-only — used for trusted writes such
// as storing a Stripe Connect result. Never import into a Client Component.
export function serviceClient() {
  const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  return createClient(url, key, { auth: { persistSession: false } });
}
