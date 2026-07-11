import type { SQSEvent, SQSBatchResponse } from "aws-lambda";
import { getDb, type NormalizeMessageV1 } from "@fin/shared";
import { normalizeStripeEvent } from "./normalize.js";

// SQS consumer. One raw Stripe event -> one canonical financial_events row.
// Upsert on the natural key makes redelivery safe. Returns partial-batch
// failures so a single bad message doesn't redeliver the whole batch.
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const db = getDb();
  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of event.Records) {
    try {
      const msg = JSON.parse(record.body) as NormalizeMessageV1;

      const raw = await db
        .from("raw_events")
        .select("payload")
        .eq("id", msg.raw_event_id)
        .single();
      if (raw.error || !raw.data) {
        throw new Error(`raw_events ${msg.raw_event_id} not found: ${raw.error?.message}`);
      }

      const canonical = normalizeStripeEvent(raw.data.payload);
      if (!canonical) {
        // Irrelevant/unmappable Stripe type — permanent, ack so it leaves the queue.
        console.log(
          `[normalize] skip ${msg.stripe_event_id} (${msg.stripe_event_type}) — not reconciled`,
        );
        continue;
      }

      const up = await db.from("financial_events").upsert(
        {
          workspace_id: msg.workspace_id,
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
        { onConflict: "workspace_id,source,event_type,external_id" },
      );
      if (up.error) throw new Error(`financial_events upsert failed: ${up.error.message}`);

      console.log(
        `[normalize] ${canonical.event_type} ${canonical.external_id} ${canonical.amount_minor} ${canonical.currency}`,
      );
    } catch (err) {
      console.error(`[normalize] record ${record.messageId} failed:`, err);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}
