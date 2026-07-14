# fin·integrity SDK — Direction & Design

_Synthesis of 8 parallel research streams (observability SDKs, fintech/payment SDKs, reconciliation/ledger competitors, SDK API design & auto-instrumentation, event ingestion backends, financial event-schema standards, API-key & compliance, GTM/positioning). Opinionated — decisions are made here; genuinely open questions are flagged **[OPEN]**._

---

## 0. The bet, in one paragraph

Turn fin·integrity from "connect your accounts and import a CSV" (pull, after-the-fact) into **"reconciliation-as-you-code"** (push, at the source). Ship an open-source Node SDK that a developer drops into their backend; it captures the **processor side** (Stripe et al.) and the **ledger side** (their own books) at the moment money moves, streams both to our ingest API, and we reconcile them and raise **typed incidents** in real time. The competitor scan found **no one ships a drop-in, in-code reconciliation SDK** — ledger vendors (Modern Treasury, Formance, Fragment, TigerBeetle) make you migrate your books onto them; reconciliation tools (Ledge, Numeral, Puzzle) reconstruct intent after the fact from connectors and sell to finance teams. **"Capture both sides in code, keep your ledger, get incidents in real time"** is unclaimed white space.

**Positioning:** _"Sentry for money movement."_ Sub-line: _"Instrument your payment and ledger events in 5 lines — we catch every charge that doesn't reconcile before your customers, finance team, or auditors do."_ Keep the word **reconciliation** prominent (SEO + CFO-legible).

---

## 1. Business model (locked)

| Decision | Choice | Why |
|---|---|---|
| **Licensing** | **Open-core**: MIT SDK, closed hosted backend | The SDK touches money data, so it must be auditable — that auditability *is* the early trust signal (substitute for not-yet-having SOC 2). The matching engine/dashboard/alerting is the moat. PostHog/Sentry playbook. |
| **Repo** | Separate public repo for the SDK (`fin-integrity-node`), MIT | User request; standard for OSS SDKs. Backend stays in this repo, closed. |
| **Metering** | **Events ingested**, generous free tier (~100k/mo) | The metric the developer controls and understands at integration time. **Do NOT** meter on reconciled dollar volume (terrifies fintech buyers, unpredictable — Tinybird's lesson) or on incidents found (perverse: charges more when their systems break). |
| **Tiers** | Free 100k → Team ~$49 (2M) → Business ~$199 (10M) → Enterprise custom | PAYG overage that decreases with volume, hard spend cap (no bill-shock), reserved-volume discount later. |
| **Wedge** | Stripe ↔ internal ledger reconciliation for one product team, self-serve free tier | Matches the existing MVP; one integration surface; universal pain; fast aha. |
| **Expansion** | more processors → more surfaces (payouts/fees/FX/tax) → finance seats → SSO/audit/SOC 2 → month-end close/evidence | Land a developer on free; expand to the finance org paying for coverage, retention, compliance. |
| **Trust order** | OSS SDK → security + data-minimization page → status page → design-partner logo → SOC 2 Type I → Type II | SOC 2 Type II is the real enterprise gate; the first three land developers/startups now. |

**First-run promise to engineer:** ship 5 lines → see the first reconciled match **and** the first surfaced discrepancy in the dashboard within ~10 minutes, **in test mode, before signup friction**. Activation metric to obsess over: _% of signups that capture their first real reconciled event within 24h._

---

## 2. The reconciliation model & domain physics

Two sides, reconciled by a shared reference:

- **Processor side** (`side: "processor"`) — the actual money movement observed from Stripe/Adyen/bank → maps to `financial_events`.
- **Ledger side** (`side: "ledger"`) — the customer's own books / intent → maps to `ledger_entries`.

**Matching rule (the single most important design invariant):** pair one processor event with one ledger event on **`reference` + `event_type`**, then **compare** `amount` and `currency`. Amount/currency are **assertions, not match keys** — if you *matched* on amount, a genuine amount mismatch (the exact bug we exist to catch) would silently fail to pair and vanish into "unmatched." This is already how the `reconcile` engine works; the SDK preserves it.

**Domain physics we must respect (from the competitor/domain research) — don't pretend these away:**

- **Timing / cut-off.** Instruction date ≠ clearing date. Keep items **open/pending** inside a tolerance window rather than flagging a break prematurely. (We already have the grace-period + coverage-watermark guards.)
- **Tolerance.** Amounts match "within tolerance" for rounding/FX/fees — not always exact. **[OPEN]** add an optional per-workspace amount tolerance.
- **Fees & gross-vs-net.** Processor fees/commissions are deducted at different points; gross rarely equals booked. The SDK should let a dev declare expected **net vs gross** + fee components, or every payout reads as a break. **[OPEN]** fee modeling — defer past v1, but design `metadata.fee_minor` now.
- **FX / multi-currency.** Instructed ≠ received due to rate + spread; flag only spreads beyond tolerance. Roadmap, not v1.
- **Partial & batched movements.** 1:1, **1:many** (one payout → many ledger lines), **many:many** (marketplace splits). v1 is 1:1; design references so 1:many is addable.
- **Refunds / chargebacks / reversals.** Distinguish failed vs returned vs reversed; partial refunds compound. This is our `missing_refund` domain and the hardest correctness surface.
- **Coverage/completeness signal.** A recon tool is only as good as its coverage — if a dev instruments only some code paths, "no incident" is meaningless. **Ship a coverage signal** so silence means *reconciled*, not *uninstrumented*. **[OPEN, important]** how to measure/surface coverage.
- **Never force a match.** For any fuzzy matching, surface **candidates + context**, let a human/rule decide (Ledge's credible stance). Over-automated matching is a reputational risk in finance.
- **Three-way reconciliation** (ledger ↔ processor ↔ **bank statement**) is the roadmap; today we do two-way. Model incident state so `PSP_MATCHED → BANK_MATCHED → FULLY_RECONCILED` is addable.

---

## 3. The event envelope

CloudEvents-shaped: a small closed set of typed identity fields + typed money + an open `metadata` bag. Maps 1:1 onto the existing tables.

| Field | Req | Type | Notes / mapping |
|---|---|---|---|
| `schema_version` | ✓ | string `"1.0"` | Envelope contract version (semver; major bump only on breaking change). |
| `event_id` | ✓ | ULID/UUID | Unique per emitted event; envelope identity, **not** a match key. |
| `idempotency_key` | ✓ | string | Dedupe anchor for at-least-once delivery. **Default = deterministic content hash** `sha256(source:side:external_id:event_type)` so a client crash/retry collapses to one row; UUID escape hatch. |
| `side` | ✓ | `processor` \| `ledger` | Which leg. Reconciler pairs one of each. |
| `source` | ✓ | string | `stripe`, `adyen`, `bank.acme`, `ledger.internal` → `financial_events.source`. |
| `event_type` | ✓ | `payment` \| `refund` | → `event_type`/`entry_type`. Tiny enum for v1; additively extensible (`chargeback`, `fee`, `payout`). |
| `reference` | ✓ | string | **The cross-side JOIN key** — the business id both sides agree on. |
| `external_id` | ✓ | string | This side's native id (`pi_…`/`re_…`, ledger row id). For traceback/idempotency, **not** cross-side matching. |
| `amount` | ✓ | `{ minor: int, currency: string, exponent?: int }` | Integer minor units + ISO-4217 lowercase; optional exponent for zero/three-decimal & custom currencies. |
| `occurred_at` | ✓ | RFC 3339 UTC | When it happened on that side → `occurred_at`. |
| `status` | ○ | string | `succeeded`/`pending`/`failed` (processor lifecycle) → `financial_events.status`. Reconcile on terminal/succeeded. |
| `direction` | ○ | `credit` \| `debit` | **[OPEN]** reserved for a future double-entry ledger model (§8). Optional in v1. |
| `metadata` | ○ | object | Free-form (customer id, order no., `fee_minor`, raw id). Consumers **must ignore unknown keys**. |

### Money model (locked)
**Integer minor units + ISO-4217 (lowercase) + optional `currency_exponent`. Never float, never decimal strings on the wire.** Represent as **BigInt/string** in the SDK, never JS `number` (Modern Treasury allows 36 digits; JS safe-int caps ~15). Exponent is a property of the currency (look up per currency for display/validation), not stored per event unless custom. `$49.99`→`4999`; `¥1000`→`1000` (JPY exp 0); `10.000 BHD`→`10000` (exp 3). Reject non-integer `minor` and PayPal-style decimal strings at the adapter boundary.

### Versioning (locked)
Single `schema_version`; **additive-only within a major** (new fields optional-with-default); **must-ignore unknown fields**; never repurpose/remove a field within a major; major bump for breaking changes, run both consumers in parallel. Publish a permissive JSON Schema per major (`additionalProperties: true` on `metadata`). This lets ingest and SDK deploy independently.

### JSON examples
```jsonc
// payment — processor side (Stripe)
{ "schema_version":"1.0","event_id":"01J…","idempotency_key":"stripe:processor:pi_3Pabc:payment",
  "side":"processor","source":"stripe","event_type":"payment","reference":"order_10432",
  "external_id":"pi_3Pabc","amount":{"minor":4999,"currency":"usd"},
  "occurred_at":"2026-07-13T14:22:05Z","status":"succeeded",
  "metadata":{"customer_id":"cus_LmN","fee_minor":175,"charge_id":"ch_3Pabc"} }

// payment — ledger side (internal)
{ "schema_version":"1.0","event_id":"01J…","idempotency_key":"ledger.internal:ledger:je_88120:payment",
  "side":"ledger","source":"ledger.internal","event_type":"payment","reference":"order_10432",
  "external_id":"je_88120","amount":{"minor":4999,"currency":"usd"},
  "occurred_at":"2026-07-13T14:22:07Z","metadata":{"gl_account":"1100-cash"} }
```
Refunds use a **distinct reference** (`order_10432:r1`) so they don't collide with the original payment on the same order.

---

## 4. SDK design (`@fin-integrity/node`)

### Public API (locked shape)
```ts
import Stripe from "stripe";
import { init, instrumentStripe } from "@fin-integrity/node";

const fi = init({
  apiKey: process.env.FIN_INTEGRITY_KEY!,      // required (env fallback FIN_INTEGRITY_KEY)
  environment: process.env.NODE_ENV,            // default from NODE_ENV
  idempotency: "deterministic",                 // "deterministic" (default) | "uuid"
  batch: { maxSize: 50, flushMs: 2000 },
  retries: 3,
  sampleRate: 1.0,                              // default 1.0 — never silently drop money events
  beforeSend: (e) => redact(e),                 // mandatory redaction hook for PII/PANs
  debug: false, dryRun: false,
  onError: (err) => logger.warn(err),           // capture failures never throw
});

fi.processor.record({ type:"payment", source:"stripe", reference:"order_10432",
  external_id: ch.id, amount:{ minor: ch.amount, currency: ch.currency },
  occurred_at: new Date(ch.created*1000).toISOString(), status:"succeeded" });

fi.ledger.record({ type:"payment", reference:"order_10432",
  external_id: row.id, amount:{ minor: row.amount, currency: row.currency },
  occurred_at: row.postedAt.toISOString() });

fi.capture(envelope);                           // low-level escape hatch (adapters + power users)

const stripe = instrumentStripe(new Stripe(key), fi);  // the magic (see below)
await fi.flush();                               // serverless: drain before the process exits
```

### Transport & reliability (from the observability research — the non-negotiables)
- **Fire-and-forget capture.** `record()` returns immediately; a background worker flushes on **size OR interval** (`maxSize` / `flushMs`). Never awaited on the money path.
- **Fail-open, always.** Every internal path wrapped in try/catch → SDK errors degrade to no-op + `onError`, **never throw into the caller**. `init()` never blocks startup.
- **Bounded queue, drop-oldest, and a dropped-event counter** reported in the next batch (Sentry client-reports pattern) so silent loss is observable — critical for a *financial* SDK.
- **Honor `429` + `Retry-After`** (stop sending, don't retry-storm); exponential backoff + jitter on 5xx/network. **Only ever retry a POST that carries an idempotency key.**
- **Default `sampleRate: 1.0`** — dropping money-movement events defeats the product. Sampling is opt-in and logs loudly when active. Rate control comes from backpressure, not probabilistic drops.
- **`flush(timeoutMs)` + `shutdown()`** with auto `SIGTERM`/`beforeExit` hooks and a `flushAt:1` immediate mode for Lambda/edge (the #1 serverless footgun).
- **Newline-delimited (envelope) batch**, gzip, hard per-batch byte cap (~500 KB) with splitting.

### `instrumentStripe` — wrap the given client, don't monkey-patch (locked)
Because the customer **hands us their Stripe instance**, we own the seam and skip all the ESM/bundler/load-order fragility that plagues APM auto-instrumentation (`require-in-the-middle` etc.). Explicit, allow-listed method wrappers:
```ts
export function instrumentStripe(stripe: Stripe, fi: FiClient): Stripe {
  wrap(stripe.charges, "create", fi, "payment");
  wrap(stripe.refunds, "create", fi, "refund");
  wrap(stripe.paymentIntents, "create", fi, "payment");
  return stripe;                                 // same typed reference, now instrumented
}
function wrap(target:any, method:string, fi:FiClient, type:string){
  const original = target[method];
  if (original.__fiWrapped) return;              // idempotent — never double-wrap
  const wrapped = async function(this:any, ...args:any[]){
    const result = await original.apply(this, args);        // NEVER block/alter the real call
    queueMicrotask(() => { try { fi.capture(mapStripe(type, result)); } catch(e){ fi._onError(e); } });
    return result;                               // preserve return/throw semantics exactly
  };
  wrapped.__fiWrapped = true; target[method] = wrapped;
}
```
Rules: capture off the hot path (`queueMicrotask`), idempotent wrapping, preserve `this`/args/return/throw, never swallow the caller's error. Long-term: if `stripe-node` ships `diagnostics_channel`/TracingChannel, subscribe to that instead. A `Proxy` was considered and rejected — it intercepts *every* property access, complicates typing, and makes the capture surface implicit (bad for an auditable financial tool).

### Idempotency (locked)
Client generates the key (server can't tell a retry from a new op otherwise). **Default deterministic content-hash**; reuse the key across network retries; mint a new one only for a genuinely new operation. Sent as the `Idempotency-Key` header.

### Packaging & DX
Near-zero runtime deps (built-in `fetch`), dual ESM + CJS, `"sideEffects:false"` + tree-shakeable named exports, `stripe` as an optional **peer** (external, not bundled). First-class TS types. **`dryRun`** (build/validate envelopes + compute idempotency keys, no network), **`debug`**, and an **in-memory capture inspector** (`fi._inspect()`) so users can unit-test that `instrumentStripe` emitted the right event without mocking HTTP — the single biggest DX win. Multi-language later via a shared JSON-Schema/OpenAPI spec as the build artifact (Stripe/Twilio model); Python next, hashing the idempotency key identically across languages (spec the exact field order).

---

## 5. Ingest backend

```
SDK ──HTTPS──▶ API Gateway (HTTP API)
                 │  Lambda authorizer: SHA-256(key) → workspace_id  (result cached, TTL)
                 ▼
           ingest Lambda ── INSERT raw_events ON CONFLICT DO NOTHING   (durable buffer + idempotency anchor)
                 │        ── enqueue { raw_event_id } to SQS           (pointer, not payload)
                 │        ── return 207 fast (per-event results)
                 ▼
              SQS (standard, ReportBatchItemFailures) ──▶ DLQ (retention ≥ 36h)
                 ▼
           writer Lambda ── upsert financial_events / insert ledger_entries
                 ▼
             Postgres ──▶ reconcile (existing runner)
```
This is the **same thin-edge / async-heavy pattern** Segment, RudderStack, PostHog, Tinybird, and Sentry Relay all use — and it mirrors the repo's existing `webhook-ingest → SQS → normalize → reconcile` chain.

**Contract:** `POST /v1/events`, JSON envelope `{ sent_at, events:[…] }` (1..N). Limits: **≤ 5 MB request, ≤ 1000 events/batch, ≤ 32 KB/event** (API GW's 10 MB / Lambda's 6 MB are hard caps). **HTTP 207 partial success** — reject bad events individually, keep good ones (Snowplow's failed-events model); never all-or-nothing. Codes: `207/200` accepted (+per-event `dedup` flag), `400` malformed, `401` bad key, `413` too large, `429` over quota (+`Retry-After`), `5xx` retriable.

**Idempotency mapped to the real constraints (locked):**
- **Transport dedup** → `raw_events UNIQUE(workspace_id, source, stripe_event_id)` with the client `event_id` as the id and `ON CONFLICT DO NOTHING RETURNING id`. Conflict ⇒ already accepted ⇒ report `dedup:true`, don't re-enqueue. A **durable, unbounded** anchor (vs peers' 5–24 h in-memory windows) — right for financial data where a retry can arrive days later.
- **Processor upsert** → `financial_events UNIQUE(workspace_id, source, event_type, external_id)` `ON CONFLICT DO UPDATE` (status/amount legitimately change: `pending→succeeded`).
- **Ledger** → **transport-dedup only.** `ledger_entries` intentionally has **no** UNIQUE on `external_ref` — genuine duplicates are exactly what reconcile Rule 2 (`duplicate_ledger`) detects. So gate ledger inserts on "already processed this `event_id`?" via the `raw_events` anchor, so a network retry can't manufacture a false `duplicate_ledger` while a real business duplicate still lands. No DynamoDB idempotency table needed — Postgres constraints already do it.

**Auth & tenancy:** `Authorization: Bearer fi_sk_live_…`; store only the hash; **Lambda authorizer resolves key→workspace with caching** so we don't hit Postgres per request. Tenancy comes **only** from the authorizer context — never trust a `workspace_id` in the body. Pipeline runs as `service_role` (BYPASSRLS), so RLS doesn't impede ingest.

**Rate limiting:** two tiers — API Gateway usage plan (QPS/burst per key) + app-level per-workspace quota (events/min & /month) enforced *before* the DB insert → `429 + Retry-After` + `X-RateLimit-Remaining`. Rate-limited requests are safe to retry (idempotent).

**Serverless specifics:** connect via the **Supabase transaction pooler `:6543`** (not `:5432`), **prepared statements off** (`prepare:false`/`?pgbouncer=true`), pg client initialized **outside the handler**, small per-container pool, keep the ingest handler tiny (auth+validate+one insert+enqueue), SQS visibility timeout ≥ 6× writer timeout. `:5432` only for migrations.

**Security:** TLS only; reject/tokenize PAN-like fields at the edge (§7); validate at the edge (JSON Schema — required fields, `amount.minor` integer ≥ 0, currency ISO-4217, size); `raw_events` is the append-only ingest audit log; WAF + throttling + quotas to contain a leaked key.

---

## 6. API keys & compliance

**Key format (locked):** `fi_sk_live_<≈28 Base62><6-char CRC32>` and `fi_sk_test_…`. Underscore separators (double-click-selectable, not a Base62 char); env in the prefix (test can never write live); ≥128 bits entropy from a CSPRNG; CRC32 checksum for offline validation + near-zero-false-positive secret scanning. Reserve `pk_`/`rk_` for future publishable/restricted keys.

**Storage (locked):** never plaintext. **SHA-256 hash** (fast hash is fine — keys are high-entropy), **prefix-indexed lookup** (`fi_sk_live_a8Kx…` indexed) → hash → constant-time compare. Show-once at creation; store masked display; throttled `last_used_at`; multiple active keys per workspace; soft-revoke (keep row for audit). New `api_keys` table:
```sql
create table api_keys (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id),
  environment text not null check (environment in ('live','test')),
  name text,
  key_prefix text not null,      -- indexed lookup fragment
  key_hash text not null,        -- sha-256 hex
  masked_display text not null,
  scopes text[] not null default '{ingest:write}',
  created_by uuid, created_at timestamptz not null default now(),
  last_used_at timestamptz, last_used_ip inet,
  expires_at timestamptz, revoked_at timestamptz,
  status text not null default 'active' check (status in ('active','revoked'))
);
create index on api_keys (key_prefix);
```
**Rotation:** overlapping two-key "Roll" (issue new → deploy → both valid during grace → expire old); we already allow N keys, so no special primitive needed. **Leak detection:** register `fi_sk_` with GitHub's Secret Scanning Partner Program + host a verify endpoint that auto-revokes on a confirmed match. **Restricted `ingest:write`-only keys from day one** — least privilege matters more when keys touch the money path.

**Compliance (the key finding):** because we handle **transaction metadata/amounts/refs — never card numbers or SAD — the SDK and ingest pipeline are OUT of PCI DSS scope.** To *stay* out: reject PAN-like input at ingest (Luhn + length) as defense-in-depth, document the boundary. The **real buyer gate is SOC 2 Type II**, not PCI. MVP posture: TLS 1.2+, at-rest encryption (Supabase/AWS defaults, verified), audit logging of key lifecycle + data access, data minimization, single documented region. Start the SOC 2 observation window early; publish a `/security` page with the roadmap as the interim trust signal. _(Not legal advice — confirm PCI scope with a QSA before external attestations.)_

---

## 7. Mapping onto the existing codebase

**Reused as-is:** `financial_events` / `ledger_entries` schema (already source-agnostic — `source` column, generic ids), the `normalize`→`reconcile`→`incidents` engine, RLS/multi-tenant, dashboard, alerts, daily report, the `webhook-ingest → SQS → …` pattern (the ingest API mirrors it).

**New:**
1. `api_keys` table + Settings → **API keys** UI (create/revoke, show-once) — the Settings shell already exists.
2. **Ingest API** — `POST /v1/events` (API GW route + Lambda authorizer + ingest Lambda), reusing `raw_events` as the durable/idempotency anchor and SQS→writer→reconcile.
3. **`fin-integrity-node`** — separate MIT repo: core queue+transport, `processor.record`/`ledger.record`/`capture`, `instrumentStripe`, `flush`/`shutdown`, `dryRun`/inspector.

**Schema deltas / [OPEN] decisions:**
- **`reference` vs `external_id`.** Today reconcile matches `financial_events.external_id == ledger_entries.external_ref` (both = the shared id). The envelope separates `reference` (shared join key) from `external_id` (per-side native id). **v1:** treat SDK `reference` as the value stored in `external_id`/`external_ref` (matches current engine). **Later:** add an explicit `reference` column to both tables + match on it, for when the two sides' native ids differ but share a business reference. **[OPEN]**
- **`raw_events.stripe_event_id`** is really a generic "source event id" — reuse it for SDK `event_id` now; optionally rename the column later. **[OPEN, low priority]**
- **Single-entry vs double-entry ledger.** Fintech/competitor research favors a Modern-Treasury-style **double-entry** ledger (direction `credit`/`debit`, balancing). **Decision: v1 stays single-entry** (matches the existing pipeline; don't force double-entry on developers). Reserve the optional `direction` field now; offer a double-entry ledger mode later for teams that want it. **[OPEN]**
- **Coverage signal** (silence = reconciled, not uninstrumented) — no design yet. **[OPEN, important]**
- **Amount tolerance** and **fee/gross-vs-net** modeling — design `metadata` hooks now, implement later. **[OPEN]**

---

## 8. Roadmap

- **PoC** — `api_keys` migration + `POST /v1/events` ingest Lambda (auth → `raw_events` anchor → SQS → writer) + minimal `fin-integrity-node` (`init`, `ledger.record`, `processor.record`) → prove a script's events flow into reconcile → incidents. Settings API-keys UI.
- **v0** — `instrumentStripe`, batching/retry/fail-open/`flush`, `dryRun` + inspector, webhook-verify helper, README quickstart + "Stripe + ledger in 10 minutes" example repo, `/security` + status page, test-mode aha.
- **v0.1** — a second adapter (Adyen or a generic webhook adapter) to prove genericness; Python SDK from the shared spec; SOC 2 Type I kickoff; first expansion surface (payouts/fees).

---

## 9. Top decisions at a glance

1. Open-core: **MIT SDK, closed backend**, separate public Node repo.
2. Positioning: **"Sentry for money movement" / reconciliation-as-you-code**; meter on **events ingested**, generous free tier.
3. Envelope: **CloudEvents-shaped**; **join on `reference`+`type`, compare `amount`+`currency`**.
4. Money: **integer minor units + ISO-4217 + optional exponent**, BigInt/string, never float.
5. SDK: **fire-and-forget, fail-open, bounded drop-oldest queue + dropped counter, honor 429, `flush()`/`shutdown()`, default sample 1.0**.
6. `instrumentStripe`: **wrap the given client explicitly** (no monkey-patching), capture off the hot path, never break the Stripe call.
7. Idempotency: **client deterministic content-hash key**, `Idempotency-Key` header; ingest anchor = `raw_events ON CONFLICT DO NOTHING`; ledger dedup at transport only (preserve `duplicate_ledger`).
8. Ingest: **API GW → cached Lambda authorizer → ingest Lambda → SQS → writer → reconcile**, 207 partial success, pooler `:6543`, per-workspace quotas.
9. Keys: **`fi_sk_live_…`+CRC32, SHA-256 stored, prefix-indexed, restricted `ingest:write` scope, overlapping rotation**.
10. Compliance: **out of PCI scope** (metadata, not card data); **SOC 2 Type II is the real gate**; reject PANs at ingest.

---

## Sources (selected, grouped)

**Observability SDKs:** Sentry [envelopes](https://develop.sentry.dev/sdk/foundations/transport/envelopes/) · [rate limiting](https://develop.sentry.dev/sdk/expected-features/rate-limiting/) · [client reports](https://develop.sentry.dev/sdk/telemetry/client-reports/) · [Lambda draining](https://docs.sentry.io/platforms/javascript/guides/aws-lambda/configuration/draining/) · [tracing channels](https://blog.sentry.io/observability-with-tracing-channels/) · [OTel batch processor](https://open-telemetry.github.io/opentelemetry-js/interfaces/_opentelemetry_sdk-trace-base.BatchSpanProcessorBrowserConfig.html) · [LaunchDarkly resilience](https://launchdarkly.com/docs/guides/sdk/resilience) · [PostHog Node](https://posthog.com/docs/libraries/node) · [Segment Node](https://segment.com/docs/connections/sources/catalog/libraries/server/node/)
**Fintech SDKs:** Stripe [idempotency](https://docs.stripe.com/api/idempotent_requests) · [currencies](https://docs.stripe.com/currencies) · [keys](https://docs.stripe.com/keys) · [restricted keys](https://docs.stripe.com/keys/restricted-api-keys) · [balance transactions](https://docs.stripe.com/api/balance_transactions/list) · [Adyen idempotency](https://docs.adyen.com/development-resources/api-idempotency) · [Modern Treasury ledger txn](https://docs.moderntreasury.com/reference/create-ledger-transaction) · [MT multi-currency](https://docs.moderntreasury.com/docs/working-with-multiple-currencies)
**Reconciliation/ledger:** [Modern Treasury Ledgers](https://www.moderntreasury.com/products/ledgers) · [Formance reconciliation](https://www.formance.com/modules/reconciliation) · [Fragment](https://fragment.dev/) · [TigerBeetle debit/credit](https://docs.tigerbeetle.com/concepts/debit-credit/) · [Ledge](https://www.ledge.co/solutions/automated-reconciliation) · [Numeral](https://www.numeral.io/payments-hub)
**SDK design / auto-instrumentation:** [OTel auto-instrumentation](https://opentelemetry.io/blog/2025/demystifying-auto-instrumentation/) · [Sentry: fixing JS observability](https://blog.sentry.io/fixing-javascript-observability/) · [Shopify idempotency](https://shopify.dev/docs/api/usage/implementing-idempotency) · [Twilio OAI generator](https://github.com/twilio/twilio-oai-generator) · [TS SDK DX](https://sevalla.com/blog/build-modern-typescript-sdk/)
**Event schema:** [CloudEvents spec](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md) · [ISO 4217](https://www.iso.org/iso-4217-currency-codes.html) · [Confluent schema evolution](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html) · [ISO 20022 currency & amount](https://www.iso20022payments.com/miscellaneous/currency-and-amount/) · [Formance double-entry](https://www.formance.com/blog/engineering/defining-double-entry)
**Ingestion:** [Segment payload limits](https://docs.segmentapis.com/tag/Payload-Limits/) · [RudderStack HTTP API](https://www.rudderstack.com/docs/api/http-api/) · [PostHog ingestion](https://posthog.com/docs/how-posthog-works/ingestion-pipeline) · [Tinybird ingestion API design](https://www.tinybird.co/blog/the-perfect-data-ingestion-api-design) · [Snowplow failed events](https://docs.snowplow.io/docs/fundamentals/failed-events/) · [AWS Lambda + SQS](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html) · [Supabase pooler](https://supabase.com/docs/guides/database/connecting-to-postgres)
**Keys/compliance:** [GitHub token formats](https://github.blog/engineering/platform-security/behind-githubs-new-authentication-token-formats/) · [GitHub secret scanning partners](https://developer.github.com/partnerships/secret-scanning/) · [PCI scope (Basis Theory)](https://blog.basistheory.com/pci-dss-scope) · [SOC 2 requirements](https://sprinto.com/blog/soc-2-requirements/)
**GTM:** [Sentry pricing](https://sentry.io/pricing/) · [PostHog open-source benefits](https://posthog.com/newsletter/open-source-benefits) · [Open-core model](https://handbook.opencoreventures.com/open-core-model/) · [Tinybird pricing change](https://www.tinybird.co/blog-posts/why-we-created-new-pricing-for-developer-plans) · [devtools GTM](https://hackmamba.io/developer-marketing/gtm-strategy-for-devtools/)
