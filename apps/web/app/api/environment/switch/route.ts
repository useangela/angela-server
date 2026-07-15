import { NextResponse } from "next/server";
import { ACTIVE_ENV_COOKIE } from "@/lib/workspace";

// Set the active environment cookie and redirect back. Mirrors the workspace
// switcher: a route handler sets cookies on a redirect reliably. The slug is
// validated per-workspace by getActiveEnvironment(), so a bogus or stale value
// safely falls back to the workspace default.
export async function GET(request: Request) {
  const url = new URL(request.url);
  const slug = url.searchParams.get("slug");
  const back = url.searchParams.get("back") || "/";
  const base = process.env.APP_URL ?? url.origin;
  const res = NextResponse.redirect(`${base}${back.startsWith("/") ? back : "/"}`);
  if (slug) res.cookies.set(ACTIVE_ENV_COOKIE, slug, { path: "/", httpOnly: true, sameSite: "lax" });
  return res;
}
