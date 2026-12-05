import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/* eslint-disable @typescript-eslint/no-explicit-any */

// A stand-in for the supabase-js query builder: every chain ends in a reply
// looked up by "<table>.<op>", so a test can make one specific write fail.
const h = vi.hoisted(() => {
  const state: { replies: Record<string, any>; calls: string[]; args: Record<string, any> } = {
    replies: {}, calls: [], args: {},
  };
  class Q {
    op = "select";
    constructor(public table: string) {}
    select() { return this; }
    insert(v?: any) { this.op = "insert"; state.args[`${this.table}.insert`] = v; return this; }
    upsert(v?: any) { this.op = "upsert"; state.args[`${this.table}.upsert`] = v; return this; }
    update() { this.op = "update"; return this; }
    delete() { this.op = "delete"; return this; }
    eq() { return this; }
    in() { return this; }
    or() { return this; }
    single() { return this.exec(); }
    maybeSingle() { return this.exec(); }
    exec(): Promise<any> {
      const key = `${this.table}.${this.op}`;
      state.calls.push(key);
      return Promise.resolve(state.replies[key] ?? { data: null, error: null });
    }
    then(onOk: any, onErr: any) { return this.exec().then(onOk, onErr); }
  }
  return { state, db: { from: (t: string) => new Q(t) } };
});

vi.mock("@angela/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@angela/shared")>();
  return { ...actual, getDb: () => h.db };
});

import { setLogSink } from "@angela/shared";
import { ingest, validateEvent, recordDeploy } from "./handler";

const WS = "00000000-0000-0000-0000-000000000001";
// Shaped like a real key so the redaction path is exercised for real.
const SECRET_KEY = "ag_sk_test_9zQwErTyUiOpAsDfGhJkLzXcVbNm";
const KEY_ROW = { id: "key_1", workspace_id: WS, status: "active", kind: "secret", env_slug: "test" };

const event = (p: Record<string, unknown> = {}) => ({
  event_id: "evt_1",
  side: "processor",
  event_type: "payment",
  reference: "pi_123",
  amount: { minor: "1000", currency: "USD" },
  idempotency_key: "idem_1",
  ...p,
});

const body = (...events: unknown[]) => JSON.stringify({ events });
const auth = `Bearer ${SECRET_KEY}`;

let lines: Record<string, any>[] = [];
let raw: string[] = [];
let restore: ReturnType<typeof setLogSink>;
const previousLevel = process.env.LOG_LEVEL;

beforeEach(() => {
  lines = [];
  raw = [];
  process.env.LOG_LEVEL = "debug";
  restore = setLogSink((line) => {
    raw.push(line);
    lines.push(JSON.parse(line));
  });
  h.state.calls = [];
  h.state.args = {};
  h.state.replies = {
    "api_keys.select": { data: KEY_ROW, error: null },
    "api_keys.update": { data: null, error: null },
    "raw_events.insert": { data: { id: "raw_1" }, error: null },
    "raw_events.delete": { data: null, error: null },
    "financial_events.upsert": { data: null, error: null },
    "ledger_entries.insert": { data: null, error: null },
    "deploys.insert": { data: { id: "dep_1" }, error: null },
  };
});

afterEach(() => {
  setLogSink(restore);
  if (previousLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = previousLevel;
});

describe("ingest contract", () => {
  it("accepts a good batch and keeps the existing response shape", async () => {
    const res = await ingest(auth, body(event()));
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      accepted: 1,
      rejected: 0,
      results: [{ event_id: "evt_1", status: "accepted", dedup: false }],
    });
  });

  it("stamps a per-event environment and auto-registers it", async () => {
    const res = await ingest(auth, body(event({ environment: "staging" })));
    expect(res.statusCode).toBe(200);
    // The event's env — not the key's env_slug ("test") — is what gets written.
    expect(h.state.args["financial_events.upsert"]).toMatchObject({ environment: "staging" });
    // …and the environment becomes discoverable in the registry.
    expect(h.state.calls).toContain("workspace_environments.upsert");
    expect(h.state.args["workspace_environments.upsert"]).toEqual([
      { workspace_id: WS, slug: "staging", name: "staging" },
    ]);
  });

  it("falls back to the key's env_slug, then production, when the event has none", async () => {
    await ingest(auth, body(event())); // KEY_ROW.env_slug === "test"
    expect(h.state.args["financial_events.upsert"]).toMatchObject({ environment: "test" });
  });

  it("keeps every status code the pre-logging contract returned", async () => {
    // Pinned against the original handler: the SDKs branch on these, and a
    // 413 quietly becoming a 400 is the kind of change nobody notices.
    const oversized = body(...Array.from({ length: 1001 }, () => event()));
    expect((await ingest(auth, oversized)).statusCode).toBe(413);
    expect((await ingest(auth, JSON.stringify({ events: [] }))).statusCode).toBe(400);
    expect((await ingest(auth, "{not json")).statusCode).toBe(400);
    expect((await ingest(undefined, body(event()))).statusCode).toBe(401);
    expect((await ingest("Bearer nonsense", body(event()))).statusCode).toBe(401);
    expect((await ingest(auth, body(event()))).statusCode).toBe(200);
    expect((await ingest(auth, body(event({ event_type: "nope" })))).statusCode).toBe(207);
  });

  it("marks an oversized batch terminal, not retryable", async () => {
    const res = await ingest(auth, body(...Array.from({ length: 1001 }, () => event())));
    expect(res.body).toMatchObject({ code: "batch_too_large", retryable: false });
  });

  it("returns 207 with per-event results when one event is bad", async () => {
    const res = await ingest(auth, body(event(), event({ event_id: "evt_2", event_type: "nope" })));
    expect(res.statusCode).toBe(207);
    expect(res.body).toMatchObject({ accepted: 1, rejected: 1 });
    const results = (res.body as any).results;
    expect(results[0]).toMatchObject({ status: "accepted" });
    expect(results[1]).toMatchObject({
      event_id: "evt_2",
      status: "rejected",
      error: "invalid event_type", // unchanged for existing SDK parsing
      code: "invalid_event_type", // additive
      retryable: false,
    });
  });
});

describe("request_id correlation", () => {
  it("returns a request_id header and stamps every log line of the request with it", async () => {
    const res = await ingest(auth, body(event()));
    const id = res.headers["x-request-id"];
    expect(id).toMatch(/^req_[0-9a-f]{24}$/);

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.request_id).toBe(id);
      expect(line.service).toBe("ingest");
    }
    // The workspace joins the story from the moment auth resolves it.
    expect(lines.some((l) => l.workspace_id === WS)).toBe(true);
  });

  it("honours an inbound x-request-id end to end", async () => {
    const res = await ingest(auth, body(event()), { "x-request-id": "cust-trace-42" });
    expect(res.headers["x-request-id"]).toBe("cust-trace-42");
    for (const line of lines) expect(line.request_id).toBe("cust-trace-42");
  });

  it("adopts a W3C traceparent when there is no x-request-id", async () => {
    await ingest(auth, body(event()), {
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    expect(lines[0]!.request_id).toBe("req_4bf92f3577b34da6a3ce929d0e0e4736");
    expect(lines[0]!.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  });

  it("puts the request_id in the error body so a customer can quote it", async () => {
    const res = await ingest(auth, "{not json");
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: "invalid_json", retryable: false });
    expect((res.body as any).request_id).toBe(res.headers["x-request-id"]);
  });
});

describe("secrets", () => {
  it("never writes the API key to a log line, on success or on failure", async () => {
    await ingest(auth, body(event()));
    h.state.replies["api_keys.select"] = { data: null, error: null };
    await ingest(auth, body(event()));

    const all = raw.join("\n");
    expect(all).not.toContain(SECRET_KEY);
    expect(all).not.toContain("9zQwErTyUiOpAsDfGhJkLzXcVbNm");
  });

  it("never echoes the API key back in an error body", async () => {
    h.state.replies["api_keys.select"] = { data: null, error: null };
    const res = await ingest(auth, body(event()));
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ code: "invalid_api_key", retryable: false });
    expect(JSON.stringify(res.body)).not.toContain(SECRET_KEY);
  });

  it("does not log the raw payload of an event (it may carry customer PII)", async () => {
    await ingest(auth, body(event({ metadata: { customer_email: "nobody@example.com" } })));
    expect(raw.join("\n")).not.toContain("nobody@example.com");
  });
});

describe("client vs transient classification", () => {
  it("rejects the dispute-status enum failure as terminal, with the value in the log", async () => {
    // The real outage: Postgres rejected every dispute with
    //   invalid input value for enum financial_event_status: "lost"
    // and it surfaced only as an opaque per-event string.
    h.state.replies["financial_events.upsert"] = {
      error: { code: "22P02", message: 'invalid input value for enum financial_event_status: "lost"' },
    };
    const res = await ingest(auth, body(event({ event_type: "dispute", status: "lost" })));

    expect(res.statusCode).toBe(207); // terminal: the client must fix it, not retry
    expect((res.body as any).results[0]).toMatchObject({
      event_id: "evt_1",
      status: "rejected",
      code: "invalid_enum_value",
      retryable: false,
    });

    const rejected = lines.find((l) => l.err?.code === "invalid_enum_value");
    expect(rejected).toBeDefined();
    expect(rejected!.err.context).toMatchObject({
      workspace_id: WS,
      event_id: "evt_1",
      event_type: "dispute",
      table: "financial_events",
      pg_enum: "financial_event_status",
      rejected_value: "lost",
      status: "lost",
    });
  });

  it("fails the whole batch with a retryable 503 when the database is down", async () => {
    // Must NOT come back as a per-event "rejected": the SDKs treat a
    // 2xx-with-rejections as terminal, so a blip would discard money events.
    h.state.replies["financial_events.upsert"] = {
      error: { code: "08006", message: "connection failure" },
    };
    const res = await ingest(auth, body(event()));

    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ code: "db_unavailable", retryable: true });
    expect((res.body as any).request_id).toBe(res.headers["x-request-id"]);
  });

  it("treats a database failure during auth as ours, not as a bad key", async () => {
    // A 401 here would tell the SDK to give up on a perfectly good key.
    h.state.replies["api_keys.select"] = { error: { code: "08006", message: "connection failure" } };
    const res = await ingest(auth, body(event()));
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ retryable: true });
  });

  it("rejects a malformed envelope without ever reaching the database", async () => {
    const res = await ingest(auth, body(event({ side: "sideways" })));
    expect(res.statusCode).toBe(207);
    expect((res.body as any).results[0]).toMatchObject({ code: "invalid_side", retryable: false });
    expect(h.state.calls).not.toContain("raw_events.insert");
  });
});

describe("the silent-drop failure mode", () => {
  it("logs a dedup hit rather than reporting a bare 'accepted'", async () => {
    h.state.replies["raw_events.insert"] = { error: { code: "23505", message: "duplicate key" } };
    const res = await ingest(auth, body(event()));

    expect((res.body as any).results[0]).toMatchObject({ status: "accepted", dedup: true });
    const dedup = lines.find((l) => l.code === "dedup_hit");
    expect(dedup).toMatchObject({ code: "dedup_hit", event_id: "evt_1", workspace_id: WS });
  });

  it("logs the rollback of the dedupe marker when the entity write fails", async () => {
    h.state.replies["financial_events.upsert"] = {
      error: { code: "23514", message: "check constraint" },
    };
    await ingest(auth, body(event()));

    expect(h.state.calls).toContain("raw_events.delete");
    expect(lines.find((l) => l.code === "dedupe_marker_rolled_back")).toMatchObject({
      raw_event_id: "raw_1",
      event_id: "evt_1",
    });
  });

  it("screams when the dedupe marker is orphaned — the event is lost forever", async () => {
    // The real bug: a dedupe marker survived a failed write, so every retry
    // returned "accepted" while the event was never stored. Nothing in the logs
    // said so. Now it is one grep.
    h.state.replies["financial_events.upsert"] = {
      error: { code: "23514", message: "check constraint" },
    };
    h.state.replies["raw_events.delete"] = { error: { code: "08006", message: "connection failure" } };
    await ingest(auth, body(event()));

    const orphan = lines.find((l) => l.code === "dedupe_marker_orphaned");
    expect(orphan).toBeDefined();
    expect(orphan!.level).toBe("error");
    expect(orphan!.raw_event_id).toBe("raw_1");
    expect(orphan!.err.context).toMatchObject({ workspace_id: WS, event_id: "evt_1", reference: "pi_123" });
  });
});

describe("recordDeploy", () => {
  const deployBody = (p: Record<string, unknown> = {}) =>
    JSON.stringify({ release: "v2.3.0", ...p });

  it("records a deploy and returns its id", async () => {
    const res = await recordDeploy(auth, deployBody(), {});
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ id: "dep_1" });
    expect(h.state.args["deploys.insert"]).toMatchObject({
      workspace_id: WS,
      release: "v2.3.0",
      environment: "test", // KEY_ROW.env_slug
      source: "api",
    });
  });

  it("rejects a bad key with 401", async () => {
    h.state.replies["api_keys.select"] = { data: null, error: null };
    const res = await recordDeploy(auth, deployBody(), {});
    expect(res.statusCode).toBe(401);
  });

  it("rejects a blank release with 400", async () => {
    const res = await recordDeploy(auth, deployBody({ release: "   " }), {});
    expect(res.statusCode).toBe(400);
  });

  it("honours an explicit environment and source", async () => {
    await recordDeploy(auth, deployBody({ environment: "production", source: "sdk" }), {});
    expect(h.state.args["deploys.insert"]).toMatchObject({ environment: "production", source: "sdk" });
  });
});

describe("validateEvent", () => {
  it("classifies every envelope failure as a terminal client error with context", () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ side: "sideways" }, "invalid_side", "side"],
      [{ event_type: "chargeback" }, "invalid_event_type", "event_type"],
      [{ reference: "" }, "missing_reference", "reference"],
      [{ amount: { minor: "12.5", currency: "usd" } }, "invalid_amount", "amount.minor"],
      [{ amount: { minor: "100", currency: "" } }, "missing_currency", "amount.currency"],
      [{ idempotency_key: null, event_id: null }, "missing_idempotency_key", "idempotency_key"],
    ];
    for (const [patch, code, field] of cases) {
      try {
        validateEvent(event(patch), { workspace_id: WS });
        throw new Error(`expected ${code} to throw`);
      } catch (err: any) {
        expect(err.code, code).toBe(code);
        expect(err.retryable, code).toBe(false);
        expect(err.httpStatus, code).toBe(400);
        expect(err.context, code).toMatchObject({ workspace_id: WS, field });
      }
    }
  });

  it("normalizes a valid envelope", () => {
    expect(validateEvent(event())).toMatchObject({
      side: "processor",
      eventType: "payment",
      anchor: "idem_1",
      source: "custom",
      currency: "usd",
      amountMinor: "1000",
    });
  });
});
