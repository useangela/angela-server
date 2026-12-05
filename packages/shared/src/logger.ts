/**
 * Structured JSON logging with implicit correlation.
 *
 * One JSON object per line, because these run in Docker/Lambda where the only
 * tools are `grep` and a log search box. No dependencies: Node ships
 * AsyncLocalStorage and JSON.
 *
 * Correlation is carried in AsyncLocalStorage rather than threaded through
 * every signature, so a log line five calls deep still carries the request_id
 * without the intermediate functions knowing it exists. Establish it once at
 * the edge (`runWithContext`) and everything underneath inherits it.
 *
 * request_id vs trace_id: request_id is OURS, one per HTTP request or worker
 * run, minted here. trace_id belongs to the customer's money event (the browser
 * SDK generates it, and it's a column on financial_events/ledger_entries) — it
 * spans many requests. Both go on the log line; neither replaces the other.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogContext {
  /** Correlation id for one HTTP request or one worker run. Always present. */
  request_id: string;
  /** Which service emitted this. */
  service?: string;
  /** W3C trace-id, when the caller sent a traceparent. */
  trace_id?: string;
  workspace_id?: string;
  environment?: string;
  [key: string]: unknown;
}

export type LogFields = Record<string, unknown>;

const storage = new AsyncLocalStorage<LogContext>();

/* ------------------------------------------------------------- redaction */

// Anything matching these never reaches a log line, no matter which field it
// arrived in or how deeply it was nested. Applied to the fully serialized line
// as a last line of defence, so even a secret concatenated into a message
// string or buried in a stack trace is caught.
const SECRET_PATTERNS: { re: RegExp; replace: string | ((m: string) => string) }[] = [
  // ag_sk_live_… / ag_pk_test_… — our API keys.
  { re: /\bag_(sk|pk)_[A-Za-z0-9_]+/g, replace: (m: string) => `${m.slice(0, 6)}[redacted]` },
  // Authorization header values in any form.
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replace: "Bearer [redacted]" },
  // JWTs (the Supabase service-role key is one).
  { re: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+/g, replace: "[redacted-jwt]" },
];

// Field names whose values are dropped wholesale, whatever they contain.
const SECRET_KEY_RE =
  /^(authorization|api_?key|apikey|secret|token|password|passwd|key_hash|key|service_role_key|supabase_service_role_key|cookie|set-cookie)$/i;

/** Scrub known secret shapes out of a serialized line. */
export function redact(text: string): string {
  let out = text;
  for (const { re, replace } of SECRET_PATTERNS) {
    out = out.replace(re, replace as string);
  }
  return out;
}

/* ---------------------------------------------------------- serialization */

function serializeError(err: Error): Record<string, unknown> {
  const out: Record<string, unknown> = { name: err.name, message: err.message };
  // AngelaError.toJSON gives us code/retryable/context.
  const maybe = err as unknown as { toJSON?: () => unknown };
  if (typeof maybe.toJSON === "function") {
    const json = maybe.toJSON();
    if (json && typeof json === "object") Object.assign(out, json);
  }
  if (err.stack) out.stack = err.stack;
  if (err.cause instanceof Error) out.cause = { name: err.cause.name, message: err.cause.message };
  else if (err.cause !== undefined) out.cause = String(err.cause);
  return out;
}

function replacer(this: unknown, key: string, value: unknown): unknown {
  if (SECRET_KEY_RE.test(key)) return "[redacted]";
  if (value instanceof Error) return serializeError(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function") return undefined;
  return value;
}

function stringify(record: Record<string, unknown>): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(record, function (key, value) {
      const v = replacer.call(this, key, value);
      if (typeof v === "object" && v !== null) {
        if (seen.has(v)) return "[circular]";
        seen.add(v);
      }
      return v;
    });
  } catch (err) {
    return JSON.stringify({ level: "error", msg: "log serialization failed", err: String(err) });
  }
}

/* ------------------------------------------------------------------- sink */

export type LogSink = (line: string) => void;

const defaultSink: LogSink = (line) => {
  process.stdout.write(line + "\n");
};

let sink: LogSink = defaultSink;

/** Swap the output sink (tests capture lines; default writes stdout). Returns
 *  the previous sink so callers can restore it. */
export function setLogSink(next: LogSink | undefined): LogSink {
  const prev = sink;
  sink = next ?? defaultSink;
  return prev;
}

function currentLevel(): LogLevel | "silent" {
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  if (raw === "silent" || raw === "off" || raw === "none") return "silent";
  return raw in LEVEL_ORDER ? (raw as LogLevel) : "info";
}

/* -------------------------------------------------------------- ids/context */

/** `req_9f2c…` — prefixed so you can tell what kind of thing you're grepping. */
export function newId(prefix = "req"): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

/** Inbound ids we accept. Bounded and charset-checked: an id from the network
 *  ends up in every log line, so it must not be able to forge JSON or grow
 *  unbounded. */
const SAFE_ID_RE = /^[A-Za-z0-9._:@/+=-]{1,128}$/;
// 00-<32 hex trace-id>-<16 hex parent-id>-<2 hex flags>
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;

function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const v = headers[name] ?? headers[name.toLowerCase()];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" && s.length > 0 ? s : undefined;
}

/** Parse a W3C traceparent into its trace-id / parent-id. */
export function parseTraceparent(value: string | undefined): { trace_id: string; span_id: string } | undefined {
  if (!value) return undefined;
  const m = TRACEPARENT_RE.exec(value.trim());
  return m ? { trace_id: m[1]!.toLowerCase(), span_id: m[2]!.toLowerCase() } : undefined;
}

/**
 * Build a log context from inbound HTTP headers.
 *
 * Precedence for request_id: `x-request-id` → the traceparent's trace-id →
 * freshly minted. Honouring the caller's id is what makes "my event vanished,
 * here's the id" a one-grep investigation.
 */
export function contextFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  base: Partial<LogContext> = {},
): LogContext {
  const tp = parseTraceparent(header(headers, "traceparent"));
  const inbound = header(headers, "x-request-id");
  const requestId =
    inbound && SAFE_ID_RE.test(inbound) ? inbound : tp ? `req_${tp.trace_id}` : newId();

  return {
    ...base,
    request_id: requestId,
    ...(tp ? { trace_id: tp.trace_id, parent_span_id: tp.span_id } : {}),
  };
}

/** Run `fn` with `ctx` bound to every log line emitted inside it (including
 *  awaited work). */
export function runWithContext<T>(ctx: LogContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/**
 * Reuse the ambient context if there is one, otherwise establish `ctx`.
 * Lets a handler be its own entry point (Lambda) or nest inside a server shim
 * that already opened a context, without minting two ids for one request.
 */
export function withContext<T>(ctx: LogContext, fn: (ctx: LogContext) => T): T {
  const existing = storage.getStore();
  if (existing) return fn(existing);
  return storage.run(ctx, () => fn(ctx));
}

/** The ambient context, if any. */
export function currentContext(): LogContext | undefined {
  return storage.getStore();
}

/** The ambient request_id, if any — for stamping response headers/bodies. */
export function currentRequestId(): string | undefined {
  return storage.getStore()?.request_id;
}

/** Add fields to the ambient context; every later line in this request carries
 *  them. Used once the workspace is known, so lines before and after auth are
 *  joined by request_id. */
export function addContext(fields: LogFields): void {
  const store = storage.getStore();
  if (store) Object.assign(store, fields);
}

/* ------------------------------------------------------------------- log */

function emit(level: LogLevel, msg: string, fields?: LogFields): void {
  const threshold = currentLevel();
  if (threshold === "silent" || LEVEL_ORDER[level] < LEVEL_ORDER[threshold]) return;

  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...storage.getStore(),
    ...fields,
  };
  sink(redact(stringify(record)));
}

export const log = {
  debug: (msg: string, fields?: LogFields): void => emit("debug", msg, fields),
  info: (msg: string, fields?: LogFields): void => emit("info", msg, fields),
  warn: (msg: string, fields?: LogFields): void => emit("warn", msg, fields),
  error: (msg: string, fields?: LogFields): void => emit("error", msg, fields),
};
