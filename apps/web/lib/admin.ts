import { notFound, redirect } from "next/navigation";
import { getUser } from "@/lib/workspace";

// The one gate for the operator superdashboard. Every /admin page reads across
// ALL customers via the service-role client (RLS bypassed), so this check is the
// only thing between an ordinary login and every tenant's money data.
//
// Single operator by design — an allowlist of emails (usually one), no roles
// table. Add a table only if a second operator ever exists.
function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Call at the TOP of every super page's own body — not just the layout. A Next
 * layout does not gate the server components nested under it, and these pages
 * touch all-customer data, so each one re-checks. Returns 404 (not a redirect)
 * so the route's existence is never advertised to a customer who probes it.
 */
export async function requireStaff(): Promise<{ email: string }> {
  const user = await getUser();
  if (!user) redirect("/login");
  const email = user.email?.toLowerCase() ?? "";
  const allow = adminEmails();
  if (!email || allow.length === 0 || !allow.includes(email)) notFound();
  return { email };
}
