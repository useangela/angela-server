import { getDb, hashApiKey, keyPrefix } from "@fin/shared";

export interface IngestResponse {
  statusCode: number;
  body: unknown;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

// SDK ingest: authenticate the key, dedupe via raw_events, write processor/ledger rows.
// Returns 207 partial success so one bad event never sinks the batch.
export async function ingest(authorization: string | undefined, rawBody: string): Promise<IngestResponse> {
  const db = getDb();

  const key = (authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!key.startsWith("fi_sk_")) return { statusCode: 401, body: { error: "missing or malformed API key" } };

  const { data: keyRow } = await db
    .from("api_keys")
    .select("id, workspace_id, status, env_slug")
    .eq("key_prefix", keyPrefix(key))
    .eq("key_hash", hashApiKey(key))
    .maybeSingle();
  if (!keyRow || keyRow.status !== "active") {
    return { statusCode: 401, body: { error: "invalid or revoked API key" } };
  }
  const workspaceId = keyRow.workspace_id as string;
  const environment = (keyRow.env_slug as string) ?? "test";
  void db.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", keyRow.id);

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { statusCode: 400, body: { error: "invalid JSON" } };
  }
  const events: any[] = Array.isArray(payload?.events) ? payload.events : [];
  if (events.length === 0) return { statusCode: 400, body: { error: "no events" } };
  if (events.length > 1000) return { statusCode: 413, body: { error: "too many events (max 1000)" } };

  const results: any[] = [];
  let accepted = 0;
  let rejected = 0;
  for (const e of events) {
    try {
      const { dedup } = await ingestOne(db, workspaceId, environment, e);
      results.push({ event_id: e?.event_id, status: "accepted", dedup });
      accepted++;
    } catch (err) {
      results.push({ event_id: e?.event_id, status: "rejected", error: (err as Error).message });
      rejected++;
    }
  }
  return { statusCode: rejected > 0 ? 207 : 200, body: { accepted, rejected, results } };
}

// Public client-events ingest: authenticate a PUBLISHABLE key (safe in the
// browser), write frontend breadcrumbs joined to backend records by trace_id.
export async function ingestClientEvents(
  authorization: string | undefined,
  rawBody: string,
): Promise<IngestResponse> {
  const db = getDb();
  const key = (authorization ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!key.startsWith("fi_pk_")) {
    return { statusCode: 401, body: { error: "a publishable key (fi_pk_…) is required" } };
  }
  const { data: keyRow } = await db
    .from("api_keys")
    .select("id, workspace_id, status, kind, env_slug")
    .eq("key_prefix", keyPrefix(key))
    .eq("key_hash", hashApiKey(key))
    .maybeSingle();
  if (!keyRow || keyRow.status !== "active" || keyRow.kind !== "publishable") {
    return { statusCode: 401, body: { error: "invalid or revoked publishable key" } };
  }
  const workspaceId = keyRow.workspace_id as string;
  const environment = (keyRow.env_slug as string) ?? "test";

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { statusCode: 400, body: { error: "invalid JSON" } };
  }
  const events: any[] = Array.isArray(payload?.events) ? payload.events : [];
  if (events.length === 0) return { statusCode: 400, body: { error: "no events" } };
  if (events.length > 500) return { statusCode: 413, body: { error: "too many events (max 500)" } };

  const rows = [];
  for (const ev of events) {
    if (!ev?.trace_id || !ev?.name) continue; // silently skip malformed breadcrumbs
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
  if (rows.length === 0) return { statusCode: 400, body: { error: "no valid breadcrumbs" } };
  const ins = await db.from("client_events").insert(rows);
  if (ins.error) return { statusCode: 500, body: { error: ins.error.message } };
  return { statusCode: 200, body: { accepted: rows.length } };
}

async function ingestOne(db: any, workspaceId: string, environment: string, e: any): Promise<{ dedup: boolean }> {
  if (e?.side !== "processor" && e?.side !== "ledger") throw new Error("invalid side");
  const KINDS = ["payment", "refund", "dispute", "payout", "subscription"];
  if (!KINDS.includes(e.event_type)) throw new Error("invalid event_type");
  if (!e.reference) throw new Error("missing reference");
  const minor = e.amount?.minor;
  if (minor == null || !/^-?\d+$/.test(String(minor))) throw new Error("invalid amount.minor (integer minor units required)");
  const currency = String(e.amount?.currency ?? "").toLowerCase();
  if (!currency) throw new Error("missing amount.currency");
  const anchor = e.idempotency_key ?? e.event_id;
  if (!anchor) throw new Error("missing idempotency_key");
  const source = e.source ?? (e.side === "ledger" ? "ledger.internal" : "custom");
  const occurredAt = e.occurred_at ?? new Date().toISOString();
  const amountMinor = String(minor);

  // Transport dedup: raw_events UNIQUE(workspace_id, source, stripe_event_id).
  const raw = await db
    .from("raw_events")
    .insert({ workspace_id: workspaceId, source, stripe_event_id: anchor, event_type: `sdk.${e.side}.${e.event_type}`, payload: e })
    .select("id")
    .single();
  if (raw.error) {
    if (raw.error.code === "23505") return { dedup: true }; // already ingested
    throw new Error(raw.error.message);
  }
  const rawId = raw.data.id as string;

  try {
    return await writeEntity(db, workspaceId, environment, e, { rawId, source, currency, amountMinor, occurredAt });
  } catch (err) {
    // The dedupe marker must not outlive the write it is marking. raw_events is
    // committed first, so a failed entity write would otherwise leave a marker
    // that makes every retry of this event return dedup:true — reported as
    // "accepted" while the event is silently lost for good.
    await db.from("raw_events").delete().eq("id", rawId);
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
      { onConflict: "workspace_id,source,external_id" },
    );
    if (up.error) throw new Error(up.error.message);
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
      { onConflict: "workspace_id,source,external_id" },
    );
    if (up.error) throw new Error(up.error.message);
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
      { onConflict: "workspace_id,source,event_type,external_id" },
    );
    if (up.error) throw new Error(up.error.message);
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
    if (ins.error) throw new Error(ins.error.message);
  }
  return { dedup: false };
}
