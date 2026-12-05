import {
  getDb,
  hashApiKey,
  keyPrefix,
  log,
  withContext,
  contextFromHeaders,
  addContext,
  fromPostgrestError,
  toFinError,
  errorBody,
  cleanEnvironment,
  AuthError,
  ValidationError,
  InternalError,
  type ErrorContext,
  type LogContext,
} from "@angela/shared";

export interface IngestResponse {
  statusCode: number;
  body: unknown;
  /** Always carries x-request-id — the id a customer quotes when an event
   *  "vanished", and the only thing we need to grep for the whole story. */
  headers: Record<string, string>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

const KINDS = ["payment", "refund", "dispute", "payout", "subscription"];
const MAX_EVENTS = 1000;
const MAX_CLIENT_EVENTS = 500;

// SDK ingest: authenticate the key, dedupe via raw_events, write processor/ledger rows.
// Returns 207 partial success so one bad event never sinks the batch.
export async function ingest(
  authorization: string | undefined,
  rawBody: string,
  headers: Record<string, string | string[] | undefined> = {},
): Promise<IngestResponse> {
  const ctx = contextFromHeaders(headers, { service: "ingest", route: "/v1/events" });
  return withContext(ctx, (bound) => runIngest(bound, authorization, rawBody));
}

async function runIngest(
  ctx: LogContext,
  authorization: string | undefined,
  rawBody: string,
): Promise<IngestResponse> {
  const startedAt = Date.now();
  const respond = (statusCode: number, body: unknown): IngestResponse => ({
    statusCode,
    body,
    headers: { "x-request-id": ctx.request_id },
  });

  try {
    const db = getDb();
    const { workspaceId, environment: keyEnv } = await authenticate(db, authorization, "secret");
    const events = parseBatch(rawBody, MAX_EVENTS);

    log.info("ingest batch received", { event_count: events.length });

    const results: any[] = [];
    const seenEnvs = new Set<string>();
    let accepted = 0;
    let rejected = 0;
    let retryableFailure: unknown;

    for (const e of events) {
      // Sentry model: environment is a per-event, free-form tag. The key's
      // env_slug is only a fallback, and "production" the ultimate default.
      const environment = cleanEnvironment(e?.environment) ?? keyEnv ?? "production";
      const evCtx: ErrorContext = {
        workspace_id: workspaceId,
        environment,
        event_id: e?.event_id,
        event_type: e?.event_type,
        side: e?.side,
      };
      try {
        const { dedup } = await ingestOne(db, workspaceId, environment, e);
        seenEnvs.add(environment);
        results.push({ event_id: e?.event_id, status: "accepted", dedup });
        accepted++;
        if (dedup) {
          // Not a no-op worth ignoring: "accepted, dedup:true" for an event we
          // never actually wrote is exactly how an event goes missing while the
          // customer holds a 200. Greppable on its own code.
          log.info("event deduped", { code: "dedup_hit", ...evCtx });
        } else {
          log.debug("event accepted", { ...evCtx });
        }
      } catch (err) {
        const fin = toFinError(err, evCtx);
        results.push({
          event_id: e?.event_id,
          status: "rejected",
          error: fin.message,
          // Additive: the SDK's existing per-event parsing is untouched, but a
          // caller can now tell "fix your payload" from "try again".
          code: fin.code,
          retryable: fin.retryable,
        });
        rejected++;
        if (fin.retryable) retryableFailure ??= fin;
        log[fin.retryable ? "error" : "warn"]("event rejected", { err: fin });
      }
    }

    // Auto-discover: any environment we just wrote into becomes visible in the
    // registry the merchant UI and reconcile read. Best-effort — the money write
    // already succeeded, so a registry hiccup must never fail the batch.
    await registerEnvironments(db, workspaceId, seenEnvs);

    // A retryable failure must NOT be flattened into a per-event rejection: the
    // SDKs treat a 2xx-with-rejections as terminal, so a database blip would
    // silently discard money events that a retry would have saved. Fail the
    // whole batch instead — every write is idempotent (raw_events UNIQUE +
    // upserts on natural keys), so the retry re-accepts the rest as dedup hits.
    if (retryableFailure) {
      const fin = toFinError(retryableFailure);
      log.error("ingest batch failed with a retryable error — asking the client to retry", {
        err: fin,
        accepted,
        rejected,
        duration_ms: Date.now() - startedAt,
      });
      return respond(fin.httpStatus, { ...errorBody(fin, ctx.request_id), accepted, rejected });
    }

    log.info("ingest batch complete", {
      accepted,
      rejected,
      duration_ms: Date.now() - startedAt,
    });
    return respond(rejected > 0 ? 207 : 200, { accepted, rejected, results });
  } catch (err) {
    const [statusCode, body] = failure(err, ctx, startedAt);
    return respond(statusCode, body);
  }
}

// Public client-events ingest: authenticate a PUBLISHABLE key (safe in the
// browser), write frontend breadcrumbs joined to backend records by trace_id.
export async function ingestClientEvents(
  authorization: string | undefined,
  rawBody: string,
  headers: Record<string, string | string[] | undefined> = {},
): Promise<IngestResponse> {
  const ctx = contextFromHeaders(headers, { service: "ingest", route: "/v1/client-events" });
  return withContext(ctx, (bound) => runClientEvents(bound, authorization, rawBody));
}

async function runClientEvents(
  ctx: LogContext,
  authorization: string | undefined,
  rawBody: string,
): Promise<IngestResponse> {
  const startedAt = Date.now();
  const respond = (statusCode: number, body: unknown): IngestResponse => ({
    statusCode,
    body,
    headers: { "x-request-id": ctx.request_id },
  });

  try {
    const db = getDb();
    const { workspaceId, environment: keyEnv } = await authenticate(db, authorization, "publishable");
    const events = parseBatch(rawBody, MAX_CLIENT_EVENTS);

    const rows = [];
    const seenEnvs = new Set<string>();
    let skipped = 0;
    for (const ev of events) {
      if (!ev?.trace_id || !ev?.name) {
        skipped++;
        continue; // malformed breadcrumbs are dropped, not fatal
      }
      const environment = cleanEnvironment(ev.environment) ?? keyEnv ?? "production";
      seenEnvs.add(environment);
      rows.push({
        workspace_id: workspaceId,
        environment,
        trace_id: String(ev.trace_id),
        name: String(ev.name),
        reference: ev.reference != null ? String(ev.reference) : null,
        data: ev.data ?? {},
        occurred_at: ev.occurred_at ?? new Date().toISOString(),
      });
    }
    if (skipped > 0) {
      log.warn("dropped malformed breadcrumbs", { code: "invalid_breadcrumb", skipped });
    }
    if (rows.length === 0) {
      throw new ValidationError("invalid_breadcrumb", "no valid breadcrumbs", {
        workspace_id: workspaceId,
        received: events.length,
      });
    }

    const ins = await db.from("client_events").insert(rows);
    if (ins.error) {
      throw fromPostgrestError(ins.error, {
        workspace_id: workspaceId,
        table: "client_events",
      });
    }

    await registerEnvironments(db, workspaceId, seenEnvs);

    log.info("client breadcrumbs accepted", {
      accepted: rows.length,
      skipped,
      duration_ms: Date.now() - startedAt,
    });
    return respond(200, { accepted: rows.length });
  } catch (err) {
    const [statusCode, body] = failure(err, ctx, startedAt);
    return respond(statusCode, body);
  }
}

// Deploy marker: authenticate a SECRET key, record a release+environment
// marker so reconcile/dashboard can annotate incidents against deploys.
export async function recordDeploy(
  authorization: string | undefined,
  rawBody: string,
  headers: Record<string, string | string[] | undefined> = {},
): Promise<IngestResponse> {
  const ctx = contextFromHeaders(headers, { service: "ingest", route: "/v1/deploys" });
  return withContext(ctx, (bound) => runDeploy(bound, authorization, rawBody));
}

async function runDeploy(
  ctx: LogContext,
  authorization: string | undefined,
  rawBody: string,
): Promise<IngestResponse> {
  const respond = (statusCode: number, body: unknown): IngestResponse => ({
    statusCode,
    body,
    headers: { "x-request-id": ctx.request_id },
  });
  try {
    const db = getDb();
    const { workspaceId, environment: keyEnv } = await authenticate(db, authorization, "secret");

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new ValidationError("invalid_json", "invalid JSON", { bytes: rawBody.length });
    }
    const release = cleanRelease(payload?.release);
    if (!release) throw new ValidationError("invalid_release", "a non-empty release label is required");

    const environment = cleanEnvironment(payload?.environment) ?? keyEnv ?? "production";
    const source = payload?.source === "sdk" ? "sdk" : "api";
    const deployedAt =
      typeof payload?.deployed_at === "string" && !Number.isNaN(Date.parse(payload.deployed_at))
        ? new Date(payload.deployed_at).toISOString()
        : new Date().toISOString();

    const ins = await db
      .from("deploys")
      .insert({ workspace_id: workspaceId, environment, release, deployed_at: deployedAt, source })
      .select("id")
      .single();
    if (ins.error) throw fromPostgrestError(ins.error, { workspace_id: workspaceId, table: "deploys" });

    log.info("deploy recorded", { environment, release, source });
    return respond(200, { id: ins.data.id });
  } catch (err) {
    const [statusCode, body] = failure(err, ctx, Date.now());
    return respond(statusCode, body);
  }
}

/** One place that turns a thrown error into a logged, classified HTTP reply. */
function failure(err: unknown, ctx: LogContext, startedAt: number): [number, unknown] {
  const fin = toFinError(err);
  log[fin.httpStatus >= 500 ? "error" : "warn"]("request failed", {
    err: fin,
    duration_ms: Date.now() - startedAt,
  });
  return [fin.httpStatus, errorBody(fin, ctx.request_id)];
}

/* ------------------------------------------------------------------- auth */

interface Principal {
  workspaceId: string;
  // The key's optional default environment. The real environment is resolved
  // per event (the SDK sends it); this is only the fallback when it doesn't.
  environment: string | null;
  keyId: string;
}

/**
 * Authenticate a presented key. The plaintext key never leaves this function —
 * not into an error message, not into a log field. Downstream we identify the
 * caller by key_id + workspace_id, which are safe to print.
 */
async function authenticate(
  db: any,
  authorization: string | undefined,
  expect: "secret" | "publishable",
): Promise<Principal> {
  const key = (authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  const wantPrefix = expect === "publishable" ? "ag_pk_" : "ag_sk_";
  if (!key.startsWith(wantPrefix)) {
    throw new AuthError(
      "missing_api_key",
      expect === "publishable"
        ? "a publishable key (ag_pk_…) is required"
        : "missing or malformed API key",
    );
  }

  const { data: keyRow, error } = await db
    .from("api_keys")
    .select("id, workspace_id, status, kind, env_slug")
    .eq("key_prefix", keyPrefix(key))
    .eq("key_hash", hashApiKey(key))
    .maybeSingle();
  // A database failure during auth is OUR problem, not a bad key — returning
  // 401 here would tell the SDK to stop retrying a perfectly good key.
  if (error) throw fromPostgrestError(error, { table: "api_keys" });

  if (!keyRow || keyRow.status !== "active") {
    throw new AuthError(
      "invalid_api_key",
      `invalid or revoked ${expect === "publishable" ? "publishable " : ""}API key`,
    );
  }
  if (expect === "publishable" && keyRow.kind !== "publishable") {
    throw new AuthError("wrong_key_kind", "invalid or revoked publishable key");
  }

  const principal: Principal = {
    workspaceId: keyRow.workspace_id as string,
    environment: (keyRow.env_slug as string | null) ?? null,
    keyId: keyRow.id as string,
  };

  // Every later line in this request carries these without being passed them.
  addContext({
    workspace_id: principal.workspaceId,
    environment: principal.environment,
    key_id: principal.keyId,
  });

  if (expect === "secret") {
    void Promise.resolve(
      db.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", principal.keyId),
    )
      .then((r: { error?: { message: string } | null } | undefined) => {
        if (r?.error) log.debug("last_used_at update failed (ignored)", { reason: r.error.message });
      })
      .catch((err: unknown) => log.debug("last_used_at update threw (ignored)", { reason: String(err) }));
  }

  return principal;
}

/**
 * Register every environment this batch wrote into, so it shows up in the
 * merchant UI and reconcile's sweep (Sentry "created on first event"). Idempotent
 * via the (workspace_id, slug) unique constraint; best-effort — a failure here
 * never fails a batch whose money writes already committed.
 */
async function registerEnvironments(db: any, workspaceId: string, envs: Set<string>): Promise<void> {
  if (envs.size === 0) return;
  const rows = [...envs].map((slug) => ({ workspace_id: workspaceId, slug, name: slug }));
  const res = await db
    .from("workspace_environments")
    .upsert(rows, { onConflict: "workspace_id,slug", ignoreDuplicates: true });
  if (res?.error) {
    log.warn("environment auto-register failed (ignored)", {
      code: "env_register_failed",
      workspace_id: workspaceId,
      reason: res.error.message,
    });
  }
}

/** Release labels are free-form (git SHA, "v2.3.0") but bounded so they stay
 *  usable as a display value. Returns the cleaned label, or null if unusable. */
export function cleanRelease(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!v || v.length > 200 || /[\n\t]/.test(v)) return null;
  return v;
}

/* -------------------------------------------------------------- validation */

function parseBatch(rawBody: string, max: number): any[] {
  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    throw new ValidationError("invalid_json", "invalid JSON", { bytes: rawBody.length });
  }
  const events: any[] = Array.isArray(payload?.events) ? payload.events : [];
  if (events.length === 0) throw new ValidationError("empty_batch", "no events");
  if (events.length > max) {
    // 413, as before — not a 400.
    throw new ValidationError(
      "batch_too_large",
      `too many events (max ${max})`,
      { received: events.length, max },
      { httpStatus: 413 },
    );
  }
  return events;
}

export interface ValidatedEvent {
  side: "processor" | "ledger";
  eventType: string;
  anchor: string;
  source: string;
  currency: string;
  amountMinor: string;
  occurredAt: string;
}

/**
 * Envelope validation. Every failure here is terminal for the caller — the
 * payload is wrong and an identical retry fails identically.
 *
 * Exported for tests: these classifications are load-bearing (a ValidationError
 * wrongly marked retryable is an infinite SDK retry loop).
 */
export function validateEvent(e: any, context: ErrorContext = {}): ValidatedEvent {
  const ctx: ErrorContext = {
    ...context,
    event_id: e?.event_id,
    event_type: e?.event_type,
    side: e?.side,
  };

  if (e?.side !== "processor" && e?.side !== "ledger") {
    throw new ValidationError("invalid_side", "invalid side", { ...ctx, field: "side", received: e?.side });
  }
  if (!KINDS.includes(e.event_type)) {
    throw new ValidationError("invalid_event_type", "invalid event_type", {
      ...ctx,
      field: "event_type",
      received: e?.event_type,
      allowed: KINDS,
    });
  }
  if (!e.reference) {
    throw new ValidationError("missing_reference", "missing reference", { ...ctx, field: "reference" });
  }
  const minor = e.amount?.minor;
  if (minor == null || !/^-?\d+$/.test(String(minor))) {
    throw new ValidationError("invalid_amount", "invalid amount.minor (integer minor units required)", {
      ...ctx,
      field: "amount.minor",
      received: minor == null ? null : String(minor),
    });
  }
  const currency = String(e.amount?.currency ?? "").toLowerCase();
  if (!currency) {
    throw new ValidationError("missing_currency", "missing amount.currency", {
      ...ctx,
      field: "amount.currency",
    });
  }
  const anchor = e.idempotency_key ?? e.event_id;
  if (!anchor) {
    throw new ValidationError("missing_idempotency_key", "missing idempotency_key", {
      ...ctx,
      field: "idempotency_key",
    });
  }

  return {
    side: e.side,
    eventType: e.event_type,
    anchor: String(anchor),
    source: e.source ?? (e.side === "ledger" ? "ledger.internal" : "custom"),
    currency,
    amountMinor: String(minor),
    occurredAt: e.occurred_at ?? new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------ write */

async function ingestOne(db: any, workspaceId: string, environment: string, e: any): Promise<{ dedup: boolean }> {
  const v = validateEvent(e, { workspace_id: workspaceId, environment });
  const ctx: ErrorContext = {
    workspace_id: workspaceId,
    environment,
    event_id: e?.event_id,
    event_type: v.eventType,
    side: v.side,
    reference: e?.reference != null ? String(e.reference) : undefined,
    trace_id: e?.trace_id ?? undefined,
  };

  // Transport dedup: raw_events UNIQUE(workspace_id, source, stripe_event_id).
  const raw = await db
    .from("raw_events")
    .insert({
      workspace_id: workspaceId,
      source: v.source,
      stripe_event_id: v.anchor,
      event_type: `sdk.${v.side}.${v.eventType}`,
      payload: e,
    })
    .select("id")
    .single();
  if (raw.error) {
    if (raw.error.code === "23505") return { dedup: true }; // already ingested
    throw fromPostgrestError(raw.error, { ...ctx, table: "raw_events" });
  }
  const rawId = raw.data.id as string;

  try {
    return await writeEntity(db, workspaceId, environment, e, {
      rawId,
      source: v.source,
      currency: v.currency,
      amountMinor: v.amountMinor,
      occurredAt: v.occurredAt,
    });
  } catch (err) {
    // The dedupe marker must not outlive the write it is marking. raw_events is
    // committed first, so a failed entity write would otherwise leave a marker
    // that makes every retry of this event return dedup:true — reported as
    // "accepted" while the event is silently lost for good.
    const del = await db.from("raw_events").delete().eq("id", rawId);
    if (del?.error) {
      // The compensating delete is the only thing between a failed write and a
      // permanently-lost event. If IT fails, every retry of this event dedups to
      // "accepted" and the money event is gone. Grepping this code is the point.
      log.error(
        "dedupe marker orphaned — retries of this event will report accepted and silently drop it",
        {
          code: "dedupe_marker_orphaned",
          raw_event_id: rawId,
          err: new InternalError("invariant_violation", del.error.message, {
            ...ctx,
            raw_event_id: rawId,
            table: "raw_events",
          }),
        },
      );
    } else {
      log.warn("rolled back dedupe marker after failed write", {
        code: "dedupe_marker_rolled_back",
        raw_event_id: rawId,
        ...ctx,
      });
    }
    throw err;
  }
}

interface WriteCtx {
  rawId: string;
  source: string;
  currency: string;
  amountMinor: string;
  occurredAt: string;
}

async function writeEntity(
  db: any,
  workspaceId: string,
  environment: string,
  e: any,
  { rawId, source, currency, amountMinor, occurredAt }: WriteCtx,
): Promise<{ dedup: boolean }> {
  const ctx: ErrorContext = {
    workspace_id: workspaceId,
    environment,
    event_id: e?.event_id,
    event_type: e?.event_type,
    side: e?.side,
    reference: e?.reference != null ? String(e.reference) : undefined,
    trace_id: e?.trace_id ?? undefined,
  };

  if (e.side === "processor" && e.event_type === "subscription") {
    // Not money movement — the container a charge is expected to arrive in.
    const up = await db.from("subscriptions").upsert(
      {
        workspace_id: workspaceId,
        environment,
        source,
        external_id: String(e.external_id ?? e.reference),
        status: e.status ?? "active",
        interval: e.interval ?? null,
        amount_minor: amountMinor,
        currency,
        current_period_start: e.current_period_start ?? null,
        current_period_end: e.current_period_end ?? null,
        trace_id: e.trace_id ?? null,
        occurred_at: occurredAt,
        raw_event_id: rawId,
      },
      { onConflict: "workspace_id,source,external_id,environment" },
    );
    if (up.error) {
      throw fromPostgrestError(up.error, { ...ctx, table: "subscriptions", status: e.status ?? "active" });
    }
    return { dedup: false };
  }

  if (e.side === "processor" && e.event_type === "payout") {
    // Payouts land in their own table (processor → bank).
    const up = await db.from("payouts").upsert(
      {
        workspace_id: workspaceId,
        environment,
        source,
        external_id: String(e.external_id ?? e.reference),
        amount_minor: amountMinor,
        currency,
        status: e.status ?? null,
        trace_id: e.trace_id ?? null,
        arrival_at: e.arrival_at ?? null,
        occurred_at: occurredAt,
        raw_event_id: rawId,
      },
      { onConflict: "workspace_id,source,external_id,environment" },
    );
    if (up.error) throw fromPostgrestError(up.error, { ...ctx, table: "payouts", status: e.status ?? null });
  } else if (e.side === "processor") {
    // v1: `reference` is the cross-side match key stored as external_id.
    const up = await db.from("financial_events").upsert(
      {
        workspace_id: workspaceId,
        environment,
        source,
        event_type: e.event_type,
        external_id: String(e.reference),
        // Disputes and refunds point back at the charge they act on.
        parent_external_id: e.parent_external_id ?? null,
        amount_minor: amountMinor,
        fee_minor: e.fee?.minor != null ? String(e.fee.minor) : null,
        currency,
        status: e.status ?? "succeeded",
        occurred_at: occurredAt,
        trace_id: e.trace_id ?? null,
        payout_id: e.payout_id ?? null,
        subscription_id: e.subscription_id ?? null,
        raw_event_id: rawId,
      },
      { onConflict: "workspace_id,source,event_type,external_id,environment" },
    );
    // `status` in the context is what made the dispute outage unreadable:
    // "invalid input value for enum financial_event_status" means nothing until
    // you know the workspace, the event, and the value that was rejected.
    if (up.error) {
      throw fromPostgrestError(up.error, {
        ...ctx,
        table: "financial_events",
        status: e.status ?? "succeeded",
      });
    }
  } else {
    const ins = await db.from("ledger_entries").insert({
      workspace_id: workspaceId,
      environment,
      external_ref: String(e.reference),
      entry_type: e.event_type,
      amount_minor: amountMinor,
      currency,
      occurred_at: occurredAt,
      trace_id: e.trace_id ?? null,
      source_filename: "sdk",
      source_row_num: null,
    });
    if (ins.error) throw fromPostgrestError(ins.error, { ...ctx, table: "ledger_entries" });
  }
  return { dedup: false };
}
