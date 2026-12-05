import type { SQSEvent, SQSBatchResponse } from "aws-lambda";
import {
  getDb,
  log,
  newId,
  runWithContext,
  addContext,
  fromPostgrestError,
  toFinError,
  InternalError,
  type NormalizeMessageV1,
} from "@angela/shared";
import { normalizeStripeEvent } from "./normalize.js";

// SQS consumer. One raw Stripe event -> one canonical financial_events row.
// Upsert on the natural key makes redelivery safe. Returns partial-batch
// failures so a single bad message doesn't redeliver the whole batch.
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const db = getDb();
  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of event.Records) {
    // No HTTP request to correlate on: the message is the unit of work, so it
    // gets the id. message_id ties the log line to the SQS message and to any
    // DLQ entry that follows.
    const ok = await runWithContext(
      { request_id: newId("msg"), service: "normalize", message_id: record.messageId },
      () => handleRecord(db, record.body),
    );
    if (!ok) batchItemFailures.push({ itemIdentifier: record.messageId });
  }

  return { batchItemFailures };
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Returns false if the message should be redelivered. */
async function handleRecord(db: any, body: string): Promise<boolean> {
  try {
    const msg = JSON.parse(body) as NormalizeMessageV1;
    addContext({
      workspace_id: msg.workspace_id,
      raw_event_id: msg.raw_event_id,
      stripe_event_id: msg.stripe_event_id,
      event_type: msg.stripe_event_type,
    });

    const raw = await db.from("raw_events").select("payload").eq("id", msg.raw_event_id).single();
    if (raw.error) throw fromPostgrestError(raw.error, { table: "raw_events" });
    if (!raw.data) {
      // We wrote this row before enqueueing the message, so its absence is our
      // bug (or a deleted row), not the caller's. Retryable: read-replica lag
      // is the likeliest cause, and the DLQ bounds the loop.
      throw new InternalError("invariant_violation", `raw_events ${msg.raw_event_id} not found`, {
        table: "raw_events",
      });
    }

    const canonical = normalizeStripeEvent(raw.data.payload);
    if (!canonical) {
      // Irrelevant/unmappable Stripe type — permanent, ack so it leaves the queue.
      log.info("skipped — not a reconciled event type", { code: "normalize_skip" });
      return true;
    }

    // environment is part of the natural key now (0020). In-flight messages from
    // before this field default to "test" — historical behavior for Stripe events.
    const environment = msg.environment ?? "test";
    const up = await db.from("financial_events").upsert(
      {
        workspace_id: msg.workspace_id,
        environment,
        source: "stripe",
        event_type: canonical.event_type,
        external_id: canonical.external_id,
        parent_external_id: canonical.parent_external_id,
        amount_minor: canonical.amount_minor,
        currency: canonical.currency,
        status: canonical.status,
        occurred_at: canonical.occurred_at,
        raw_event_id: msg.raw_event_id,
      },
      { onConflict: "workspace_id,source,event_type,external_id,environment" },
    );
    // status is in the context on purpose: a status our enum doesn't have is
    // how the dispute outage looked from here, and the value has to be in the
    // log line for the message to mean anything.
    if (up.error) {
      throw fromPostgrestError(up.error, {
        table: "financial_events",
        event_type: canonical.event_type,
        reference: canonical.external_id,
        status: canonical.status,
      });
    }

    log.info("normalized", {
      event_type: canonical.event_type,
      reference: canonical.external_id,
      amount_minor: canonical.amount_minor,
      currency: canonical.currency,
    });
    return true;
  } catch (err) {
    const fin = toFinError(err);
    // Non-retryable messages still go back on the queue: SQS's receive count
    // parks them in the DLQ, which is a visible place to be. Acking them here
    // would drop a money event on the floor with nothing left to inspect.
    log.error("record failed — returning to queue", { err: fin, retryable: fin.retryable });
    return false;
  }
}
