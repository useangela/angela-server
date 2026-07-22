/// <reference path="./.sst/platform/config.d.ts" />

/**
 * fin-integrity infrastructure (SST v3, all-AWS, eu-west-1).
 *
 * Resource naming carries the stage: deploy with `--stage prod` and every
 * physical resource is named `fin-integrity-prod-*`, so a later `staging` or a
 * developer's personal stage never collides. The stage IS the environment
 * boundary — don't hardcode "prod" into logical names.
 *
 *   sst secret set <Name> <value> --stage prod    # once, per stage
 *   sst deploy --stage prod
 *   sst dev --stage <you>                          # local, live-reload
 *
 * The database is Supabase (external, EU region) — there is no RDS/VPC and
 * therefore no NAT Gateway. Point NEXT_PUBLIC/SUPABASE secrets at the EU
 * Supabase project for this stage.
 */
export default $config({
  app(input) {
    return {
      name: "fin-integrity",
      // prod is precious: keep resources on `sst remove`, and block accidental deletes.
      removal: input?.stage === "prod" ? "retain" : "remove",
      protect: input?.stage === "prod",
      home: "aws",
      providers: { aws: { region: "eu-west-1" } },
    };
  },

  async run() {
    // Node 22 for every function — the new @supabase/supabase-js (2.110+) needs a
    // native WebSocket, which only exists on Node 22+. On Node 20 the DB client
    // throws "native WebSocket not found" on first use. (Code targets node20 at
    // build; node22 runs it fine.)
    $transform(sst.aws.Function, (args) => {
      args.runtime ??= "nodejs22.x";
    });

    // ---- Secrets (set per stage before deploy) --------------------------------
    // Required: Supabase (EU project) + Stripe webhook signing secret.
    const supabaseUrl = new sst.Secret("SupabaseUrl");
    const supabasePublishableKey = new sst.Secret("SupabasePublishableKey");
    const supabaseSecretKey = new sst.Secret("SupabaseSecretKey");
    const stripeWebhookSecret = new sst.Secret("StripeWebhookSecret");
    // Optional integrations — default "" so they don't block deploy; env parsing
    // treats blank as unset. Override with `sst secret set` when you wire them.
    const slackWebhookUrl = new sst.Secret("SlackWebhookUrl", "");
    const resendApiKey = new sst.Secret("ResendApiKey", "");
    // Operator superdashboard allowlist (comma-separated emails). Empty by default:
    // the /admin console 404s for everyone until you set it.
    const adminEmails = new sst.Secret("AdminEmails", "");

    // Injected as plain env vars so the existing zod env schema reads them via
    // process.env unchanged. AWS_REGION is provided by the Lambda runtime
    // (= eu-west-1), so the SQS client picks up the right region automatically.
    const supabaseEnv = {
      SUPABASE_URL: supabaseUrl.value,
      SUPABASE_SECRET_KEY: supabaseSecretKey.value,
    };

    // ---- Async normalization queue (webhook -> normalize) ---------------------
    // Visibility timeout must be >= the consumer's timeout (AWS rejects the event
    // source mapping otherwise); 6x is the recommended ratio for SQS triggers.
    const normalizeQueue = new sst.aws.Queue("NormalizeQueue", { visibilityTimeout: "6 minutes" });
    normalizeQueue.subscribe({
      handler: "services/normalize-event/src/handler.handler",
      environment: { ...supabaseEnv },
      timeout: "1 minute",
    });

    // ---- Ingest API: SDK events + browser client events -----------------------
    // CORS matters here: the browser SDK posts client events with a publishable
    // key from the page, and reads our x-request-id back off its own errors.
    const ingestApi = new sst.aws.ApiGatewayV2("IngestApi", {
      cors: {
        allowOrigins: ["*"],
        allowMethods: ["POST", "OPTIONS"],
        allowHeaders: ["authorization", "content-type", "x-request-id", "traceparent"],
        exposeHeaders: ["x-request-id"],
      },
    });
    // One Lambda, two routes — it routes on path exactly like the local server.
    for (const route of ["POST /v1/events", "POST /v1/client-events", "POST /v1/deploys"]) {
      ingestApi.route(route, {
        handler: "services/ingest/src/lambda.handler",
        environment: { ...supabaseEnv },
      });
    }

    // ---- Stripe webhook API ---------------------------------------------------
    const webhookApi = new sst.aws.ApiGatewayV2("WebhookApi");
    webhookApi.route("POST /webhooks/stripe", {
      handler: "services/webhook-ingest/src/handler.handler",
      // link grants SQS:SendMessage; the URL is passed so the sender skips a lookup.
      link: [normalizeQueue],
      environment: {
        ...supabaseEnv,
        NORMALIZE_QUEUE_URL: normalizeQueue.url,
        STRIPE_WEBHOOK_SECRET: stripeWebhookSecret.value,
        WEBHOOK_SKIP_SIGNATURE: "false", // never skip signature verification in prod
      },
    });

    // ---- Ledger uploads: an S3 bucket that triggers ledger-import on upload ----
    // A CSV dropped here fires the import natively (S3 event source) — no webhook,
    // no Supabase Storage.
    const ledgerBucket = new sst.aws.Bucket("LedgerUploads");
    ledgerBucket.notify({
      notifications: [
        {
          name: "LedgerImport",
          function: {
            handler: "services/ledger-import/src/lambda.handler",
            environment: { ...supabaseEnv, LEDGER_BUCKET: ledgerBucket.name },
            link: [ledgerBucket], // grants the function read on the bucket
            timeout: "5 minutes",
          },
          events: ["s3:ObjectCreated:*"],
          filterSuffix: ".csv",
        },
      ],
    });

    // ---- Scheduled workers ----------------------------------------------------
    // reconcile: hourly, sweeps every workspace × environment (see scheduled.ts
    // for why it must call reconcileAll() with no argument).
    new sst.aws.Cron("ReconcileCron", {
      schedule: "rate(1 hour)",
      function: {
        handler: "services/reconcile/src/scheduled.handler",
        environment: { ...supabaseEnv },
        timeout: "5 minutes",
      },
    });
    // daily-report: 08:00 UTC. Needs Resend to actually email; writes any PDF to
    // /tmp (the only writable path on Lambda) in mock mode.
    new sst.aws.Cron("DailyReportCron", {
      schedule: "cron(0 8 * * ? *)",
      function: {
        handler: "services/daily-report/src/scheduled.handler",
        environment: {
          ...supabaseEnv,
          RESEND_API_KEY: resendApiKey.value,
          SLACK_WEBHOOK_URL: slackWebhookUrl.value,
          REPORT_FROM: "fin-integrity <reports@fin-integrity.eu>",
          REPORT_OUT_DIR: "/tmp",
        },
        timeout: "5 minutes",
      },
    });

    // ---- Dashboard (Next.js SSR via OpenNext) ---------------------------------
    const web = new sst.aws.Nextjs("Web", {
      path: "apps/web",
      // The dashboard's ledger upload PUTs the CSV here; the bucket then triggers
      // ledger-import. link grants the write; LEDGER_BUCKET is the target name.
      link: [ledgerBucket],
      environment: {
        NEXT_PUBLIC_SUPABASE_URL: supabaseUrl.value,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: supabasePublishableKey.value,
        SUPABASE_URL: supabaseUrl.value,
        SUPABASE_SECRET_KEY: supabaseSecretKey.value,
        LEDGER_BUCKET: ledgerBucket.name,
        ADMIN_EMAILS: adminEmails.value,
        // Stripe Connect onboarding falls back to mock mode when unset — add
        // STRIPE_* secrets and a custom domain (APP_URL) before wiring real
        // Connect.
      },
    });

    return {
      web: web.url,
      ingestApi: ingestApi.url,
      webhookApi: webhookApi.url,
      ledgerBucket: ledgerBucket.name,
      normalizeQueue: normalizeQueue.url,
    };
  },
});
