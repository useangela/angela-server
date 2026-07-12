// Local shim: stands in for the SQS event-source mapping. Long-polls the queue
// (ElasticMQ locally), builds an SQSEvent, invokes the SAME handler Lambda runs,
// and deletes only successfully-processed messages (failures redeliver after
// the visibility timeout — mirrors partial-batch behaviour).
import type { SQSEvent, SQSRecord } from "aws-lambda";
import { resolveNormalizeQueueUrl, receiveMessages, deleteMessage, loadDotenv } from "@fin/shared";
import { handler } from "./handler.js";

loadDotenv();

async function poll(): Promise<void> {
  const url = await resolveNormalizeQueueUrl();
  console.log(`[normalize-event] polling ${url}`);

  for (;;) {
    try {
      const messages = await receiveMessages(url, { max: 10, waitSeconds: 10 });
      if (messages.length === 0) continue;

      const records = messages.map((m) => ({
        messageId: m.MessageId,
        receiptHandle: m.ReceiptHandle,
        body: m.Body ?? "",
      })) as unknown as SQSRecord[];

      const result = await handler({ Records: records } as SQSEvent);
      const failed = new Set(result.batchItemFailures.map((f) => f.itemIdentifier));

      for (const m of messages) {
        if (m.MessageId && !failed.has(m.MessageId) && m.ReceiptHandle) {
          await deleteMessage(url, m.ReceiptHandle);
        }
      }
    } catch (err) {
      console.error("[normalize-event] poll error:", err);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

void poll();
