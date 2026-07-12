import { NextResponse } from "next/server";
import { getUser, getWorkspace } from "@/lib/workspace";
import { serviceClient } from "@/lib/supabase/service";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const base = process.env.APP_URL ?? url.origin;

  const user = await getUser();
  if (!user) return NextResponse.redirect(`${base}/login`);
  const ws = await getWorkspace();
  if (!ws) return NextResponse.redirect(`${base}/onboarding`);

  let stripeAccountId: string;
  let livemode = false;
  let scope = "read_only";

  if (url.searchParams.get("mock")) {
    // Local mock: pretend a Standard account connected.
    stripeAccountId = "acct_mock_" + Math.random().toString(36).slice(2, 10);
  } else {
    const code = url.searchParams.get("code");
    if (!code) return NextResponse.redirect(`${base}/onboarding?error=missing_code`);
    const resp = await fetch("https://connect.stripe.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_secret: process.env.STRIPE_SECRET_KEY ?? "",
      }),
    });
    const data = (await resp.json()) as {
      stripe_user_id?: string;
      livemode?: boolean;
      scope?: string;
      error_description?: string;
    };
    if (!resp.ok || !data.stripe_user_id) {
      return NextResponse.redirect(
        `${base}/onboarding?error=${encodeURIComponent(data.error_description ?? "oauth_failed")}`,
      );
    }
    stripeAccountId = data.stripe_user_id;
    livemode = Boolean(data.livemode);
    scope = data.scope ?? "read_only";
  }

  // Trusted server write (bypasses RLS): store the connection + activate.
  const svc = serviceClient();
  const conn = await svc
    .from("stripe_connections")
    .upsert(
      { workspace_id: ws.id, stripe_account_id: stripeAccountId, scope, livemode, status: "connected" },
      { onConflict: "workspace_id,stripe_account_id" },
    );
  if (conn.error) {
    return NextResponse.redirect(`${base}/onboarding?error=${encodeURIComponent(conn.error.message)}`);
  }
  await svc
    .from("workspaces")
    .update({ stripe_account_id: stripeAccountId, onboarding_status: "active" })
    .eq("id", ws.id);

  return NextResponse.redirect(`${base}/`);
}
