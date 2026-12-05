/// <reference path="./.sst/platform/config.d.ts" />

/**
 * angela infrastructure (SST v3, all-AWS, eu-west-1).
 *
 * The backend is two containers built from one Dockerfile (Rust, NestRS):
 *   - api    — the HTTP edge behind a load balancer: SDK ingest
 *              (/v1/events, /v1/client-events, /v1/deploys) and Stripe
 *              webhooks (/webhooks/stripe);
 *   - worker — the normalize queue, ledger imports off S3 notifications, the
 *              hourly reconcile and the daily report (each fired once across
 *              replicas, claimed in Postgres).
 *
 * Resource naming carries the stage: deploy with `--stage prod` and every
 * physical resource is named `angela-prod-*`, queues included (the binaries
 * read them through ANGELA_SQS__QUEUE_PREFIX), so stages never collide.
 *
 *   sst secret set <Name> <value> --stage prod    # once, per stage
 *   sst deploy --stage prod
 *
 * The database is Supabase (external, EU region). The binaries connect to its
 * Postgres directly: DatabaseUrl is the project's connection string (the
 * pooler's session mode, port 5432, sslmode=require).
 */
export default $config({
  app(input) {
    return {
      name: "angela",
      // prod is precious: keep resources on `sst remove`, and block accidental deletes.
      removal: input?.stage === "prod" ? "retain" : "remove",
      protect: input?.stage === "prod",
      home: "aws",
      providers: { aws: { region: "eu-west-1" } },
    };
  },

  async run() {
    const region = "eu-west-1";
    const prefix = `${$app.name}-${$app.stage}-`;

    // ---- Secrets (set per stage before deploy) --------------------------------
    const databaseUrl = new sst.Secret("DatabaseUrl");
    const supabaseUrl = new sst.Secret("SupabaseUrl");
    const supabasePublishableKey = new sst.Secret("SupabasePublishableKey");
    const supabaseSecretKey = new sst.Secret("SupabaseSecretKey");
    const stripeWebhookSecret = new sst.Secret("StripeWebhookSecret");
    // Optional integrations. Unset ones are left out of the environment, which
    // the binaries read as "not configured" (Slack off, Resend in mock mode).
    const slackWebhookUrl = new sst.Secret("SlackWebhookUrl", "");
    const resendApiKey = new sst.Secret("ResendApiKey", "");
    // Operator superdashboard allowlist (comma-separated emails).
    const adminEmails = new sst.Secret("AdminEmails", "");

    // ---- Network --------------------------------------------------------------
    // Tasks run in private subnets; a single EC2 NAT instance (fck-nat) gives
    // them egress to Supabase, Stripe, Slack and Resend at a fraction of a NAT
    // Gateway's price.
    const vpc = new sst.aws.Vpc("Vpc", { nat: "ec2" });
    const cluster = new sst.aws.Cluster("Cluster", { vpc });

    // ---- Queues ---------------------------------------------------------------
    const queue = (id: string, name: string, args: sst.aws.QueueArgs = {}) =>
      new sst.aws.Queue(id, {
        ...args,
        transform: { queue: { name: `${prefix}${name}` } },
      });
    // webhook → normalize. NestRS retries a job and files one that keeps
    // failing in `<queue>-dlq` itself, with its reason attached.
    const normalizeDlq = queue("NormalizeDlq", "normalize-dlq");
    const normalizeQueue = queue("NormalizeQueue", "normalize", { visibilityTimeout: "6 minutes" });
    // S3 ObjectCreated → ledger-uploads → worker. Foreign messages: SQS's own
    // redrive parks one that keeps failing.
    const ledgerUploadsDlq = queue("LedgerUploadsDlq", "ledger-uploads-dlq");
    const ledgerUploads = queue("LedgerUploadsQueue", "ledger-uploads", {
      visibilityTimeout: "6 minutes",
      dlq: { queue: ledgerUploadsDlq.arn, retry: 5 },
    });

    // ---- Ledger uploads -------------------------------------------------------
    const ledgerBucket = new sst.aws.Bucket("LedgerUploads");
    ledgerBucket.notify({
      notifications: [
        {
          name: "LedgerImport",
          queue: ledgerUploads,
          events: ["s3:ObjectCreated:*"],
          filterSuffix: ".csv",
        },
      ],
    });

    // ---- Backend containers ---------------------------------------------------
    // Every variable carries the ANGELA_ prefix (the image sets
    // NESTRS_ENV_PREFIX=ANGELA). AWS credentials come from the task role that
    // `link` grants.
    const optional = (name: string, secret: sst.Secret) =>
      secret.value.apply((v) => (v ? { [name]: v } : ({} as Record<string, string>)));
    const environment = $resolve([
      optional("ANGELA_APP__SLACK_WEBHOOK_URL", slackWebhookUrl),
      optional("ANGELA_APP__RESEND_API_KEY", resendApiKey),
    ]).apply(([slack, resend]) => ({
      ANGELA_ENV: "production",
      RUST_LOG: "info",
      ANGELA_SEAORM__URL: databaseUrl.value,
      ANGELA_SQS__REGION: region,
      ANGELA_SQS__QUEUE_PREFIX: prefix,
      ANGELA_STORAGE__URL: $interpolate`s3://${ledgerBucket.name}`,
      ANGELA_STORAGE__REGION: region,
      ANGELA_APP__STRIPE_WEBHOOK_SECRET: stripeWebhookSecret.value,
      ANGELA_APP__REPORT_FROM: "angela <reports@angela.eu>",
      ANGELA_APP__REPORT_OUT_DIR: "/tmp", // writable on Fargate; PDFs only in mock mode
      ...slack,
      ...resend,
    }));

    const api = new sst.aws.Service("Api", {
      cluster,
      image: { context: ".", dockerfile: "Dockerfile", target: "api" },
      link: [normalizeQueue, normalizeDlq],
      // CORS: the browser SDK posts client events with a publishable key and
      // reads our x-request-id back off its own errors.
      environment: $resolve([environment]).apply(([env]) => ({
        ...env,
        ANGELA_HTTP__CORS_ORIGINS: "*",
        ANGELA_HTTP__CORS_METHODS: "POST,OPTIONS",
        ANGELA_HTTP__CORS_HEADERS: "authorization,content-type,x-request-id,traceparent",
        ANGELA_HTTP__CORS_EXPOSED_HEADERS: "x-request-id",
        // A batch of 1000 SDK events stays well under API Gateway's old 6 MB cap.
        ANGELA_HTTP__MAX_BODY_BYTES: "6291456",
      })),
      cpu: "0.5 vCPU",
      memory: "1 GB",
      scaling: { min: 2, max: 6, cpuUtilization: 60 },
      loadBalancer: {
        rules: [{ listen: "80/http", forward: "8080/http" }],
        health: { "8080/http": { path: "/health/ready", interval: "10 seconds" } },
      },
    });

    new sst.aws.Service("Worker", {
      cluster,
      image: { context: ".", dockerfile: "Dockerfile", target: "worker" },
      link: [normalizeQueue, normalizeDlq, ledgerUploads, ledgerUploadsDlq, ledgerBucket],
      environment,
      cpu: "0.5 vCPU",
      memory: "1 GB",
      // Scheduled sweeps claim each occurrence in Postgres, so more than one
      // replica is safe; two keep the queues drained through a deploy.
      scaling: { min: 2, max: 4, cpuUtilization: 70 },
    });

    // ---- Dashboard (Next.js SSR via OpenNext) ---------------------------------
    const web = new sst.aws.Nextjs("Web", {
      path: "apps/web",
      // The dashboard's ledger upload PUTs the CSV here; the bucket then
      // notifies the worker. link grants the write; LEDGER_BUCKET is the target.
      link: [ledgerBucket],
      environment: {
        NEXT_PUBLIC_SUPABASE_URL: supabaseUrl.value,
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: supabasePublishableKey.value,
        SUPABASE_URL: supabaseUrl.value,
        SUPABASE_SECRET_KEY: supabaseSecretKey.value,
        LEDGER_BUCKET: ledgerBucket.name,
        ADMIN_EMAILS: adminEmails.value,
      },
    });

    return {
      web: web.url,
      api: api.url,
      ledgerBucket: ledgerBucket.name,
      normalizeQueue: normalizeQueue.url,
    };
  },
});
