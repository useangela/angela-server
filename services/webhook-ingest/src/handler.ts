import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import Stripe from "stripe";
import {
  getEnv,
  assertEnv,
  getDb,
  sendMessage,
  resolveNormalizeQueueUrl,
  type NormalizeMessageV1,
} from "@fin/shared";

// Lambda handler (prod entry). Verify the Stripe signature, durably persist the
// raw payload, enqueue for async normalization, return 200 fast. Nothing else.
// Idempotency: raw_events has UNIQUE(workspace_id, source, stripe_event_id).
export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const env = getEnv();

  const rawBody =
    event.isBase64Encoded && event.body
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body ?? "";

  // 1. Verify signature (or skip in local dev).
  let stripeEvent: Stripe.Event;
  if (env.WEBHOOK_SKIP_SIGNATURE) {
    try {
      stripeEvent = JSON.parse(rawBody) as Stripe.Event;
    } catch {
      return { statusCode: 400, body: "Invalid JSON body" };
    }
  } else {
    const { STRIPE_WEBHOOK_SECRET } = assertEnv(["STRIPE_WEBHOOK_SECRET"]);
    const sig =
      event.headers["stripe-signature"] ?? event.headers["Stripe-Signature"];
    if (!sig) return { statusCode: 400, body: "Missing Stripe-Signature header" };
    // apiKey isn't used by constructEvent; a placeholder is fine.
    const stripe = new Stripe("sk_test_placeholder");
    try {
      stripeEvent = stripe.webhooks.constructEvent(rawBody, sig, STRIPE_WEBHOOK_SECRET!);
    } catch (err) {
      // Bad signature is a permanent failure — 400, never 5xx (Stripe would
      // retry a request that can never succeed).
      return { statusCode: 400, body: `Signature check failed: ${(err as Error).message}` };
    }
  }

  const db = getDb();

  // 2. Persist raw event (idempotent). On unique conflict, reuse existing id.
  let rawEventId: string;
  const insert = await db
    .from("raw_events")
    .insert({
      workspace_id: env.WORKSPACE_ID,
      source: "stripe",
      stripe_event_id: stripeEvent.id,
      event_type: stripeEvent.type,
      api_version: stripeEvent.api_version ?? null,
      payload: stripeEvent as unknown as Record<string, unknown>,
    })
    .select("id")
    .single();

  if (insert.error) {
    if (insert.error.code === "23505") {
      const existing = await db
        .from("raw_events")
        .select("id")
        .eq("workspace_id", env.WORKSPACE_ID)
        .eq("source", "stripe")
        .eq("stripe_event_id", stripeEvent.id)
        .single();
      if (existing.error || !existing.data) {
        return { statusCode: 500, body: "Lookup after conflict failed" };
      }
      rawEventId = existing.data.id as string;
    } else {
      // Real DB error — 500 so Stripe retries (insert is idempotent).
      return { statusCode: 500, body: `DB error: ${insert.error.message}` };
    }
  } else {
    rawEventId = insert.data.id as string;
  }

  // 3. Enqueue for normalization.
  const message: NormalizeMessageV1 = {
    schema_version: 1,
    type: "stripe.event.received",
    workspace_id: env.WORKSPACE_ID,
    raw_event_id: rawEventId,
    stripe_event_id: stripeEvent.id,
    stripe_event_type: stripeEvent.type,
    received_at: new Date().toISOString(),
    idempotency_key: stripeEvent.id,
  };
  try {
    const queueUrl = await resolveNormalizeQueueUrl();
    await sendMessage(queueUrl, message);
  } catch (err) {
    // raw_event is durable; 500 lets Stripe retry the whole (idempotent) step.
    return { statusCode: 500, body: `Enqueue failed: ${(err as Error).message}` };
  }

  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ received: true }),
  };
}
