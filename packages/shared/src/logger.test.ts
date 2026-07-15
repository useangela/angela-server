import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  log,
  setLogSink,
  runWithContext,
  withContext,
  contextFromHeaders,
  currentContext,
  currentRequestId,
  addContext,
  parseTraceparent,
  newId,
  redact,
} from "./logger";
import { ValidationError, TransientError } from "./errors";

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
});

afterEach(() => {
  setLogSink(restore);
  if (previousLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = previousLevel;
});

describe("structured output", () => {
  it("emits one JSON object per line with ts/level/msg", () => {
    log.info("hello", { n: 1 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "info", msg: "hello", n: 1 });
    expect(typeof lines[0]!.ts).toBe("string");
    expect(raw[0]).not.toContain("\n");
  });

  it("logs outside any request context without throwing", () => {
    log.warn("no context here");
    expect(lines[0]).toMatchObject({ level: "warn", msg: "no context here" });
    expect(lines[0]!.request_id).toBeUndefined();
  });

  it("honours LOG_LEVEL", () => {
    process.env.LOG_LEVEL = "warn";
    log.debug("dropped");
    log.info("dropped");
    log.warn("kept");
    log.error("kept");
    expect(lines.map((l) => l.msg)).toEqual(["kept", "kept"]);
  });

  it("serializes a FinError with its code, retryable flag and context", () => {
    log.error("event rejected", {
      err: new ValidationError("invalid_event_type", "invalid event_type", {
        workspace_id: "ws_1",
        event_id: "evt_1",
      }),
    });
    expect(lines[0]!.err).toMatchObject({
      name: "ValidationError",
      code: "invalid_event_type",
      retryable: false,
      http_status: 400,
      context: { workspace_id: "ws_1", event_id: "evt_1" },
    });
  });

  it("survives circular structures", () => {
    const a: any = { name: "a" };
    a.self = a;
    log.info("circular", { a });
    expect(lines[0]!.a).toMatchObject({ name: "a", self: "[circular]" });
  });
});

describe("request_id correlation", () => {
  it("puts the request_id on every line emitted while handling the request", async () => {
    // The point of the whole exercise: a line five calls deep, after an await,
    // still says which request it belongs to — without being passed anything.
    async function deep() {
      await Promise.resolve();
      log.info("deep line");
    }
    async function middle() {
      log.info("middle line");
      await deep();
    }

    await runWithContext({ request_id: "req_test_1", service: "ingest" }, async () => {
      log.info("top line");
      await middle();
    });

    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line.request_id).toBe("req_test_1");
      expect(line.service).toBe("ingest");
    }
  });

  it("keeps concurrent requests from leaking ids into each other", async () => {
    const one = runWithContext({ request_id: "req_one" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      log.info("from one");
    });
    const two = runWithContext({ request_id: "req_two" }, async () => {
      log.info("from two");
    });
    await Promise.all([one, two]);

    const byMsg = Object.fromEntries(lines.map((l) => [l.msg, l.request_id]));
    expect(byMsg["from one"]).toBe("req_one");
    expect(byMsg["from two"]).toBe("req_two");
  });

  it("addContext enriches every subsequent line in the same request", async () => {
    await runWithContext({ request_id: "req_x" }, async () => {
      log.info("before auth");
      addContext({ workspace_id: "ws_42" });
      log.info("after auth");
    });
    expect(lines[0]!.workspace_id).toBeUndefined();
    expect(lines[1]!.workspace_id).toBe("ws_42");
    // Both lines still join on request_id — that's what makes it one story.
    expect(lines[0]!.request_id).toBe(lines[1]!.request_id);
  });

  it("exposes the ambient request_id for response headers", async () => {
    await runWithContext({ request_id: "req_y" }, async () => {
      expect(currentRequestId()).toBe("req_y");
      expect(currentContext()?.request_id).toBe("req_y");
    });
    expect(currentRequestId()).toBeUndefined();
  });

  it("withContext joins an existing context instead of minting a second id", () => {
    // A handler that can be its own entry point (Lambda) or nest inside the
    // local server shim must not produce two ids for one request.
    runWithContext({ request_id: "req_outer" }, () => {
      const got = withContext({ request_id: "req_inner" }, (ctx) => ctx.request_id);
      expect(got).toBe("req_outer");
    });
    // With no ambient context it establishes its own.
    expect(withContext({ request_id: "req_fresh" }, (ctx) => ctx.request_id)).toBe("req_fresh");
  });

  it("mints unique prefixed ids", () => {
    expect(newId()).toMatch(/^req_[0-9a-f]{24}$/);
    expect(newId("run")).toMatch(/^run_[0-9a-f]{24}$/);
    expect(newId()).not.toBe(newId());
  });
});

describe("inbound trace context", () => {
  it("honours an inbound x-request-id", () => {
    const ctx = contextFromHeaders({ "x-request-id": "cust-abc-123" });
    expect(ctx.request_id).toBe("cust-abc-123");
  });

  it("falls back to the W3C traceparent trace-id, and records the trace", () => {
    const ctx = contextFromHeaders({
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    expect(ctx.request_id).toBe("req_4bf92f3577b34da6a3ce929d0e0e4736");
    expect(ctx.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(ctx.parent_span_id).toBe("00f067aa0ba902b7");
  });

  it("prefers x-request-id over traceparent but keeps both", () => {
    const ctx = contextFromHeaders({
      "x-request-id": "cust-1",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    expect(ctx.request_id).toBe("cust-1");
    expect(ctx.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  });

  it("generates an id when nothing is offered", () => {
    expect(contextFromHeaders({}).request_id).toMatch(/^req_[0-9a-f]{24}$/);
  });

  it("rejects a hostile inbound id rather than letting it into every log line", () => {
    // An id from the network is printed on every line of the request; it must
    // not be able to inject JSON/newlines or grow without bound.
    for (const bad of ['abc"\n{"level":"error"', "x".repeat(200), "a b", ""]) {
      const ctx = contextFromHeaders({ "x-request-id": bad });
      expect(ctx.request_id).toMatch(/^req_[0-9a-f]{24}$/);
    }
  });

  it("ignores a malformed traceparent", () => {
    expect(parseTraceparent("garbage")).toBeUndefined();
    expect(parseTraceparent("00-tooshort-00f067aa0ba902b7-01")).toBeUndefined();
    expect(parseTraceparent(undefined)).toBeUndefined();
  });

  it("carries the base fields through", () => {
    const ctx = contextFromHeaders({}, { service: "ingest", route: "/v1/events" });
    expect(ctx).toMatchObject({ service: "ingest", route: "/v1/events" });
  });
});

describe("secrets never reach a log line", () => {
  const SECRET = "fi_sk_live_9zQwErTyUiOpAsDfGhJkLzXc123456";

  it("redacts a secret key however it arrives", () => {
    log.info(`authenticating with ${SECRET}`, {
      headers: { authorization: `Bearer ${SECRET}` },
      nested: { deeply: { key_material: SECRET } },
      err: new TransientError("db_error", `failed for ${SECRET}`, { presented: SECRET }),
    });
    const line = raw.join("");
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain("9zQwErTyUiOpAsDfGhJkLzXc123456");
    // Enough survives to know a key was involved, without the key itself.
    expect(line).toContain("fi_sk_[redacted]");
  });

  it("redacts a secret buried in a thrown error's stack", () => {
    const err = new Error(`upstream rejected ${SECRET}`);
    log.error("boom", { err });
    expect(raw.join("")).not.toContain(SECRET);
  });

  it("drops values of secret-named fields wholesale", () => {
    log.info("auth", {
      authorization: "Bearer whatever",
      api_key: "anything at all",
      password: "hunter2",
      token: "t0k3n",
      key_hash: "deadbeef",
    });
    expect(lines[0]).toMatchObject({
      authorization: "[redacted]",
      api_key: "[redacted]",
      password: "[redacted]",
      token: "[redacted]",
      key_hash: "[redacted]",
    });
    expect(raw.join("")).not.toContain("hunter2");
  });

  it("redacts publishable keys, bearer tokens and JWTs", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abc123signature";
    expect(redact("fi_pk_test_abc123XYZ")).toBe("fi_pk_[redacted]");
    expect(redact("Authorization: Bearer sk-abcdef123456")).toContain("Bearer [redacted]");
    expect(redact(`SUPABASE_SERVICE_ROLE_KEY=${jwt}`)).toBe(
      "SUPABASE_SERVICE_ROLE_KEY=[redacted-jwt]",
    );
  });

  it("leaves non-secret text alone", () => {
    log.info("event accepted", { reference: "pi_3ABC", workspace_id: "ws_1" });
    expect(lines[0]).toMatchObject({ reference: "pi_3ABC", workspace_id: "ws_1" });
  });
});
