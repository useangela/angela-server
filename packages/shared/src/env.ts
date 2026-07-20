import { z } from "zod";
import { InternalError } from "./errors.js";

// One schema for every runner. Most fields are optional because each runner
// only needs a subset; call assertEnv(...) in a handler to fail fast on the
// vars it actually requires.
const EnvSchema = z.object({
  WORKSPACE_ID: z.string().uuid().default("00000000-0000-0000-0000-000000000001"),

  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SECRET_KEY: z.string().optional(),

  AWS_REGION: z.string().default("us-east-1"),
  AWS_ACCESS_KEY_ID: z.string().default("test"),
  AWS_SECRET_ACCESS_KEY: z.string().default("test"),
  SQS_ENDPOINT: z.string().url().optional(),
  S3_ENDPOINT: z.string().url().optional(),   // local MinIO; unset in prod = real AWS S3
  NORMALIZE_QUEUE_URL: z.string().optional(),

  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  WEBHOOK_SKIP_SIGNATURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  RECONCILE_CRON: z.string().default("0 * * * *"),
  RECONCILE_LOOKBACK_MINUTES: z.coerce.number().int().positive().default(10080),
  RECONCILE_GRACE_PERIOD_HOURS: z.coerce.number().int().positive().default(26),

  // Amount-match policy for Rule 4 (amount_mismatch). Defaults reproduce exact
  // equality (no behavior change). Raise the tolerance or enable fee-net to
  // suppress false positives from FX rounding / net-of-fee ledger booking.
  RECONCILE_AMOUNT_TOLERANCE_BPS: z.coerce.number().nonnegative().default(0),
  RECONCILE_AMOUNT_TOLERANCE_MIN_MINOR: z.coerce.number().int().nonnegative().default(0),
  RECONCILE_FEE_NET: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  SLACK_WEBHOOK_URL: z.string().url().optional(),
  LEDGER_BUCKET: z.string().default("ledger-uploads"),

  // Daily report (email via Resend). Unset RESEND_API_KEY => mock mode (writes PDF locally).
  RESEND_API_KEY: z.string().optional(),
  REPORT_FROM: z.string().default("fin-integrity <reports@fin-integrity.test>"),
  REPORT_CRON: z.string().default("0 8 * * *"),
  REPORT_OUT_DIR: z.string().default("./out"),

  WEBHOOK_PORT: z.coerce.number().int().positive().default(3000),
  LEDGER_IMPORT_PORT: z.coerce.number().int().positive().default(3001),
  INGEST_PORT: z.coerce.number().int().positive().default(3005),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

export function getEnv(): Env {
  if (!cached) {
    // Treat blank env values (e.g. `SLACK_WEBHOOK_URL=` in .env) as unset so
    // optionals/defaults apply instead of failing url/format validation.
    const nonEmpty = Object.fromEntries(
      Object.entries(process.env).filter(([, v]) => v !== ""),
    );
    cached = EnvSchema.parse(nonEmpty);
  }
  return cached;
}

// Fail fast with a clear message if a required var is missing/blank.
export function assertEnv<K extends keyof Env>(keys: K[]): Pick<Env, K> {
  const env = getEnv();
  const missing = keys.filter((k) => env[k] === undefined || env[k] === "");
  if (missing.length > 0) {
    // Not the caller's fault and not transient — our deploy is broken. 500.
    throw new InternalError("config_error", `Missing required env var(s): ${missing.join(", ")}`, {
      missing_env: missing.map(String),
    });
  }
  return env;
}
