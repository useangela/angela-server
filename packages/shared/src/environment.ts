// Sentry-style environment tags: free-form strings, but with the same guardrails
// Sentry enforces so they stay usable as labels and URL segments.
//   - trimmed; empty is treated as "not provided"
//   - max 64 chars
//   - no whitespace (incl. newlines) or forward slashes
//   - not the literal "none" (case-insensitive)
// Case is otherwise preserved (environments are case-sensitive).

const MAX_LEN = 64;
const INVALID = /[\s/]/; // whitespace (space, tab, newline) or forward slash

/**
 * Returns the cleaned environment string, or null if absent/invalid — the caller
 * decides the fallback (the API key's default, then "production"). Used by both
 * ingest and, in mirrored form, the SDK.
 */
export function cleanEnvironment(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!v || v.length > MAX_LEN || INVALID.test(v) || v.toLowerCase() === "none") return null;
  return v;
}
