import { NextResponse } from "next/server";
import { getUser } from "@/lib/workspace";

function baseUrl(reqUrl: string): string {
  return process.env.APP_URL ?? new URL(reqUrl).origin;
}

// Begin Stripe Connect. With a real STRIPE_CONNECT_CLIENT_ID we redirect to
// Stripe's OAuth consent screen; locally (no client id) we short-circuit to the
// callback in mock mode so onboarding is fully clickable without Stripe creds.
export async function GET(request: Request) {
  const base = baseUrl(request.url);
  const user = await getUser();
  if (!user) return NextResponse.redirect(`${base}/login`);

  const clientId = process.env.STRIPE_CONNECT_CLIENT_ID;
  if (!clientId) {
    return NextResponse.redirect(`${base}/api/stripe/connect/callback?mock=1`);
  }

  const state = crypto.randomUUID();
  const authorize = new URL("https://connect.stripe.com/oauth/v2/authorize");
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("scope", "read_only");
  authorize.searchParams.set("redirect_uri", `${base}/api/stripe/connect/callback`);
  authorize.searchParams.set("state", state);

  const res = NextResponse.redirect(authorize.toString());
  res.cookies.set("stripe_oauth_state", state, { httpOnly: true, sameSite: "lax", path: "/" });
  return res;
}
