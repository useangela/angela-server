/**
 * Backend error taxonomy.
 *
 * The distinction that pays for itself here is CLIENT (the caller must change
 * something — retrying the identical request is pointless) vs TRANSIENT (we are
 * having a bad minute — retrying is the correct thing to do). The SDKs retry
 * 5xx/429 and treat 4xx as terminal, so `retryable` and `httpStatus` must never
 * disagree: a client error marked retryable is an infinite retry loop, and a
 * transient error marked terminal is a money event dropped on the floor.
 *
 * Every error carries structured `context` (workspace, event_id, event_type, …)
 * instead of string-concatenating it into the message, so log lines stay
 * greppable by field and messages stay stable enough to group by.
 */

/** Structured, machine-readable context. Never put secrets in here — the logger
 *  redacts known shapes, but the cheapest secret to protect is one never added. */
export interface ErrorContext {
  workspace_id?: string;
  environment?: string;
  event_id?: string;
  event_type?: string;
  side?: string;
  reference?: string;
  trace_id?: string;
  /** The offending field path, e.g. "amount.minor". */
  field?: string;
  table?: string;
  /** Postgres SQLSTATE, when the error came back from the database. */
  pg_code?: string;
  [key: string]: unknown;
}

export interface AngelaErrorJson {
  name: string;
  code: string;
  message: string;
  retryable: boolean;
  http_status: number;
  context: ErrorContext;
  cause?: string;
}

/**
 * Base class. Subclasses fix `retryable` and `httpStatus` for the whole class
 * so a call site cannot get the classification wrong — it only picks a `code`.
 */
export abstract class AngelaError extends Error {
  /** Stable, greppable identifier. Never reword these — dashboards key off them. */
  abstract readonly code: string;
  /** True iff retrying the identical request could plausibly succeed. */
  abstract readonly retryable: boolean;
  abstract readonly httpStatus: number;
  readonly context: ErrorContext;

  constructor(message: string, context: ErrorContext = {}, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.context = context;
  }

  /** Wire/log shape. The logger serializes errors through this. */
  toJSON(): AngelaErrorJson {
    const out: AngelaErrorJson = {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      http_status: this.httpStatus,
      context: this.context,
    };
    if (this.cause !== undefined) {
      out.cause = this.cause instanceof Error ? this.cause.message : String(this.cause);
    }
    return out;
  }
}

/* ------------------------------------------------------------------ client */

/** The envelope the caller sent is wrong. Caught before we touch the database. */
export type ValidationCode =
  | "invalid_json"
  | "invalid_side"
  | "invalid_event_type"
  | "missing_reference"
  | "invalid_amount"
  | "missing_currency"
  | "missing_idempotency_key"
  | "empty_batch"
  | "batch_too_large"
  | "invalid_breadcrumb"
  | "invalid_import_event"
  | "invalid_release";

/** Client statuses a validation failure is allowed to use. `retryable` stays
 *  false whichever one it is — the caller must change the request either way. */
export type ValidationStatus = 400 | 413 | 422;

export class ValidationError extends AngelaError {
  override readonly code: ValidationCode;
  override readonly retryable = false;
  override readonly httpStatus: ValidationStatus;

  constructor(
    code: ValidationCode,
    message: string,
    context: ErrorContext = {},
    // Only the status varies (an oversized batch is a 413, not a 400) — the
    // classification itself is not the call site's to make.
    options: { httpStatus?: ValidationStatus } = {},
  ) {
    super(message, context);
    this.code = code;
    this.httpStatus = options.httpStatus ?? 400;
  }
}

export type AuthCode = "missing_api_key" | "invalid_api_key" | "wrong_key_kind";

export class AuthError extends AngelaError {
  override readonly code: AuthCode;
  override readonly retryable = false;
  override readonly httpStatus = 401;

  constructor(code: AuthCode, message: string, context: ErrorContext = {}) {
    super(message, context);
    this.code = code;
  }
}

/**
 * The database rejected data the caller supplied — an enum value that doesn't
 * exist, a null in a NOT NULL column, a failed check. Structurally a client
 * error, but we only find out at write time, so it gets its own class and
 * carries the SQLSTATE.
 *
 * This is the class of the `invalid input value for enum financial_event_status:
 * "lost"` outage: retrying forever would never have helped, and the caller could
 * not have known from a 500.
 */
export type DataRejectedCode =
  | "invalid_enum_value"
  | "invalid_field_value"
  | "not_null_violation"
  | "foreign_key_violation"
  | "check_violation"
  | "unique_violation"
  | "value_out_of_range";

export class DataRejectedError extends AngelaError {
  override readonly code: DataRejectedCode;
  override readonly retryable = false;
  override readonly httpStatus = 422;

  constructor(code: DataRejectedCode, message: string, context: ErrorContext = {}, options?: { cause?: unknown }) {
    super(message, context, options);
    this.code = code;
  }
}

/* --------------------------------------------------------------- transient */

/** We are degraded. Retrying is correct — every backend write is idempotent
 *  (raw_events UNIQUE + upserts on natural keys), so a retry cannot double-book. */
export type TransientCode =
  | "db_unavailable"
  | "db_timeout"
  | "db_conflict"
  | "db_error"
  | "upstream_unavailable";

export class TransientError extends AngelaError {
  override readonly code: TransientCode;
  override readonly retryable = true;
  override readonly httpStatus = 503;

  constructor(code: TransientCode, message: string, context: ErrorContext = {}, options?: { cause?: unknown }) {
    super(message, context, options);
    this.code = code;
  }
}

/**
 * Our bug, our misconfiguration, our broken deploy.
 *
 * Deliberately retryable: the caller is holding a money event, our writes are
 * idempotent, and the SDKs retry 5xx regardless of what this flag says — so
 * claiming `retryable: false` next to a 500 would be a lie the client ignores.
 * The event waits in the SDK's retry buffer while we fix the deploy, instead of
 * being discarded. The alert comes from the log line, not from the client.
 */
export type InternalCode =
  | "internal_error"
  | "schema_error"
  | "config_error"
  | "invariant_violation";

export class InternalError extends AngelaError {
  override readonly code: InternalCode;
  override readonly retryable = true;
  override readonly httpStatus = 500;

  constructor(code: InternalCode, message: string, context: ErrorContext = {}, options?: { cause?: unknown }) {
    super(message, context, options);
    this.code = code;
  }
}

/* ------------------------------------------------------------ classifiers */

/** Shape of a PostgREST/supabase-js error (`{ data, error }`). */
export interface PostgrestErrorLike {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

// SQLSTATE classes we care about. Anything unlisted falls through to transient
// on purpose: an unknown database failure that we wrongly call terminal loses a
// money event, while one we wrongly call transient costs a few retries and
// lands in a DLQ. Retry is the cheaper mistake.
const DATA_REJECTED: Record<string, DataRejectedCode> = {
  "22001": "value_out_of_range", // string_data_right_truncation
  "22003": "value_out_of_range", // numeric_value_out_of_range
  "22007": "invalid_field_value", // invalid_datetime_format
  "22P02": "invalid_field_value", // invalid_text_representation (enums land here)
  "23502": "not_null_violation",
  "23503": "foreign_key_violation",
  "23505": "unique_violation",
  "23514": "check_violation",
};

const TRANSIENT: Record<string, TransientCode> = {
  "40001": "db_conflict", // serialization_failure
  "40P01": "db_conflict", // deadlock_detected
  "53300": "db_unavailable", // too_many_connections
  "55P03": "db_timeout", // lock_not_available
  "57014": "db_timeout", // query_canceled
  "57P01": "db_unavailable", // admin_shutdown
  "57P03": "db_unavailable", // cannot_connect_now
};

/** `invalid input value for enum financial_event_status: "lost"` */
const ENUM_RE = /invalid input value for enum (\w+): "([^"]*)"/;

/**
 * Turn a supabase-js `error` into a classified AngelaError.
 *
 * This is the single place the client/transient call is made for database
 * failures, so the call sites can't each get it subtly wrong.
 */
export function fromPostgrestError(error: PostgrestErrorLike, context: ErrorContext = {}): AngelaError {
  const pgCode = error.code ?? undefined;
  const message = error.message ?? "database error";
  const ctx: ErrorContext = { ...context, ...(pgCode ? { pg_code: pgCode } : {}) };
  if (error.details) ctx.pg_details = error.details;

  const enumMatch = ENUM_RE.exec(message);
  if (enumMatch) {
    // The exact shape of the dispute-status outage: a value the schema has
    // never heard of. Terminal, and the enum + value are in the context.
    return new DataRejectedError(
      "invalid_enum_value",
      `database rejected value for enum ${enumMatch[1]}`,
      { ...ctx, pg_enum: enumMatch[1], rejected_value: enumMatch[2] },
      { cause: message },
    );
  }

  if (pgCode && DATA_REJECTED[pgCode]) {
    return new DataRejectedError(DATA_REJECTED[pgCode]!, message, ctx);
  }
  if (pgCode && TRANSIENT[pgCode]) {
    return new TransientError(TRANSIENT[pgCode]!, message, ctx);
  }
  // 08xxx connection_exception, 53xxx insufficient_resources.
  if (pgCode && (pgCode.startsWith("08") || pgCode.startsWith("53"))) {
    return new TransientError("db_unavailable", message, ctx);
  }
  // 42xxx syntax/undefined table/column, 428xx insufficient privilege: we
  // shipped a bad migration or a bad query. The caller can't fix it.
  if (pgCode && (pgCode.startsWith("42") || pgCode === "3F000")) {
    return new InternalError("schema_error", message, ctx);
  }

  return new TransientError("db_error", message, ctx);
}

/** Normalize anything thrown into a AngelaError, preserving an existing one. */
export function toFinError(err: unknown, context: ErrorContext = {}): AngelaError {
  if (err instanceof AngelaError) return err;
  if (err instanceof Error) {
    return new InternalError("internal_error", err.message, context, { cause: err });
  }
  return new InternalError("internal_error", String(err), context);
}

/** Should the caller retry? Unknown (non-Fin) errors default to yes. */
export function isRetryable(err: unknown): boolean {
  return err instanceof AngelaError ? err.retryable : true;
}

/**
 * The body we hand back on an HTTP error. `error` stays a plain string for
 * backwards compatibility; `code`/`retryable`/`request_id` are additive.
 */
export function errorBody(err: unknown, requestId?: string): Record<string, unknown> {
  const fin = toFinError(err);
  return {
    error: fin.message,
    code: fin.code,
    retryable: fin.retryable,
    ...(requestId ? { request_id: requestId } : {}),
  };
}
