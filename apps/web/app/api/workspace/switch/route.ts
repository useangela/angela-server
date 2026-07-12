import { NextResponse } from "next/server";
import { ACTIVE_WS_COOKIE } from "@/lib/workspace";

// Set the active workspace cookie and redirect. A route handler sets cookies on
// the redirect response reliably (unlike a server action + redirect). If the id
// isn't one the user belongs to, getActiveWorkspace() safely falls back.
export async function GET(request: Request) {
  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  const base = process.env.APP_URL ?? url.origin;
  const res = NextResponse.redirect(`${base}/`);
  if (id) res.cookies.set(ACTIVE_WS_COOKIE, id, { path: "/", httpOnly: true, sameSite: "lax" });
  return res;
}
