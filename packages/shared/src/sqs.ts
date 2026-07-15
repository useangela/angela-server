import {
  SQSClient,
  SendMessageCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
  type Message,
} from "@aws-sdk/client-sqs";
import { InternalError } from "./errors.js";
import { getEnv } from "./env.js";
import { NORMALIZE_QUEUE_NAME } from "./constants.js";

let cached: SQSClient | undefined;

// One SQS client. Locally the endpoint points at ElasticHTTP (ElasticMQ); in
// prod SQS_ENDPOINT is unset and the SDK uses real AWS SQS.
export function getSqs(): SQSClient {
  if (cached) return cached;
  const env = getEnv();
  cached = new SQSClient({
    region: env.AWS_REGION,
    ...(env.SQS_ENDPOINT ? { endpoint: env.SQS_ENDPOINT } : {}),
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    },
  });
  return cached;
}

export async function sendMessage(queueUrl: string, body: unknown): Promise<void> {
  await getSqs().send(
    new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(body) }),
  );
}

export async function receiveMessages(
  queueUrl: string,
  opts: { max?: number; waitSeconds?: number } = {},
): Promise<Message[]> {
  const res = await getSqs().send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: opts.max ?? 10,
      WaitTimeSeconds: opts.waitSeconds ?? 10,
    }),
  );
  return res.Messages ?? [];
}

export async function deleteMessage(queueUrl: string, receiptHandle: string): Promise<void> {
  await getSqs().send(
    new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }),
  );
}

export async function getQueueUrl(name: string): Promise<string> {
  const res = await getSqs().send(new GetQueueUrlCommand({ QueueName: name }));
  if (!res.QueueUrl) throw new InternalError("config_error", `Queue not found: ${name}`, { queue: name });
  return res.QueueUrl;
}

// Prefer an explicit env URL (real SQS in prod); otherwise resolve by name from
// the endpoint (ElasticMQ locally). This keeps host-vs-container networking from
// leaking into every handler.
export async function resolveNormalizeQueueUrl(): Promise<string> {
  const env = getEnv();
  if (env.NORMALIZE_QUEUE_URL) return env.NORMALIZE_QUEUE_URL;
  return getQueueUrl(NORMALIZE_QUEUE_NAME);
}
