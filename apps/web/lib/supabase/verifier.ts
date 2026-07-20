import { createClient } from "@supabase/supabase-js";

/**
 * Throwaway anon client for checking a credential, nothing else.
 *
 * Verifying a password means calling signInWithPassword, which on the
 * cookie-bound server client would rotate the caller's session as a side effect
 * of a mere check — and on a wrong guess, leave them in a half-signed-out state.
 * This client persists nothing, so a check is only ever a check.
 *
 * Auth still runs through Supabase, so its rate limits apply to guesses here.
 */
export function verifierClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}
