import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import Stripe from "stripe";
import {
  getEnv,
  assertEnv,
  getDb,
  sendMessage,
  resolveNormalizeQueueUrl,
  log,
  withContext,
  contextFromHeaders,
  addContext,
  fromPostgrestError,
  toFinError,
  ValidationError,
  InternalError,
  type NormalizeMessageV1,
  type LogContext,
} from "@angela/shared";

// Lambda handler (prod entry). Verify the Stripe signature, durably persist the
// raw payload, enqueue for async normalization, return 200 fast. Nothing else.
// Idempotency: raw_events has UNIQUE(workspace_id, source, stripe_event_id).
export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const ctx = contextFromHeaders(event.headers ?? {}, {
    service: "webhook-ingest",
    route: "/webhooks/stripe",
  });
  return withContext(ctx, (bound) => runWebhook(bound, event));
}

async function runWebhook(
  ctx: LogContext,
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> {
  const env = getEnv();
  const startedAt = Date.now();
  // Stripe reads the status code, not the body — but the id has to come back
  // either way, so a webhook we mishandled can be found from Stripe's dashboard.
  const reply = (statusCode: number, body: string | object): APIGatewayProxyResultV2 => ({
    statusCode,
    headers: { "content-type": "application/json", "x-request-id": ctx.request_id },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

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
      const err = new ValidationError("invalid_json", "Invalid JSON body", { bytes: rawBody.length });
      log.warn("webhook rejected", { err });
      return reply(400, "Invalid JSON body");
    }
  } else {
    const { STRIPE_WEBHOOK_SECRET } = assertEnv(["STRIPE_WEBHOOK_SECRET"]);
    const sig =
      event.headers["stripe-signature"] ?? event.headers["Stripe-Signature"];
    if (!sig) {
      log.warn("webhook rejected", {
        err: new ValidationError("invalid_json", "Missing Stripe-Signature header"),
      });
      return reply(400, "Missing Stripe-Signature header");
    }
    // apiKey isn't used by constructEvent; a placeholder is fine.
    const stripe = new Stripe("sk_test_placeholder");
    try {
      stripeEvent = stripe.webhooks.constructEvent(rawBody, sig, STRIPE_WEBHOOK_SECRET!);
    } catch (err) {
      // Bad signature is a permanent failure — 400, never 5xx (Stripe would
      // retry a request that can never succeed).
      log.warn("webhook signature check failed", {
        code: "invalid_signature",
        reason: (err as Error).message,
      });
      return reply(400, `Signature check failed: ${(err as Error).message}`);
    }
  }

  addContext({ stripe_event_id: stripeEvent.id, event_type: stripeEvent.type });
  log.info("webhook received", { workspace_id: env.WORKSPACE_ID });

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
        const err = existing.error
          ? fromPostgrestError(existing.error, { table: "raw_events", op: "lookup after conflict" })
          : new InternalError("invariant_violation", "unique conflict but no existing row", {
              table: "raw_events",
              stripe_event_id: stripeEvent.id,
            });
        log.error("lookup after conflict failed", { err });
        return reply(500, "Lookup after conflict failed");
      }
      rawEventId = existing.data.id as string;
      log.info("webhook deduped", { code: "dedup_hit", raw_event_id: rawEventId });
    } else {
      // Real DB error — 500 so Stripe retries (insert is idempotent).
      const err = fromPostgrestError(insert.error, { table: "raw_events", op: "persist raw event" });
      log.error("could not persist raw event", { err });
      return reply(500, `DB error: ${insert.error.message}`);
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
    // Stripe's own live/test split becomes the environment, so test webhooks
    // never reconcile against live money.
    environment: stripeEvent.livemode ? "production" : "test",
  };
  try {
    const queueUrl = await resolveNormalizeQueueUrl();
    await sendMessage(queueUrl, message);
  } catch (err) {
    // raw_event is durable; 500 lets Stripe retry the whole (idempotent) step.
    // Worth an error line: the payload is saved but nothing will normalize it
    // until Stripe retries, so a silent failure here is a stalled money event.
    log.error("enqueue failed — raw event stored but not normalized", {
      err: toFinError(err, { raw_event_id: rawEventId }),
      code: "enqueue_failed",
      raw_event_id: rawEventId,
    });
    return reply(500, `Enqueue failed: ${(err as Error).message}`);
  }

  log.info("webhook accepted", { raw_event_id: rawEventId, duration_ms: Date.now() - startedAt });
  return reply(200, { received: true });
}
