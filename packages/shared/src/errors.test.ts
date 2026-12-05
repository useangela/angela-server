import { describe, it, expect } from "vitest";
import {
  AngelaError,
  ValidationError,
  AuthError,
  DataRejectedError,
  TransientError,
  InternalError,
  fromPostgrestError,
  toFinError,
  isRetryable,
  errorBody,
} from "./errors";

describe("error taxonomy", () => {
  it("keeps retryable and httpStatus consistent for every class", () => {
    // The SDKs retry 5xx/429 and treat 4xx as terminal. If a class disagrees
    // with its own status code, the client does the opposite of what we meant:
    // an infinite retry loop, or a money event dropped.
    const all: AngelaError[] = [
      new ValidationError("invalid_side", "x"),
      new ValidationError("batch_too_large", "x", {}, { httpStatus: 413 }),
      new AuthError("invalid_api_key", "x"),
      new DataRejectedError("invalid_enum_value", "x"),
      new TransientError("db_unavailable", "x"),
      new InternalError("internal_error", "x"),
    ];
    for (const err of all) {
      expect(err.retryable, `${err.name} (${err.httpStatus})`).toBe(err.httpStatus >= 500);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe(err.constructor.name);
    }
  });

  it("classifies client errors as terminal", () => {
    const err = new ValidationError("invalid_event_type", "invalid event_type", {
      event_id: "evt_1",
      received: "chargeback",
    });
    expect(err.retryable).toBe(false);
    expect(err.httpStatus).toBe(400);
    expect(err.code).toBe("invalid_event_type");
  });

  it("classifies transient errors as retryable", () => {
    const err = new TransientError("db_unavailable", "connection refused");
    expect(err.retryable).toBe(true);
    expect(err.httpStatus).toBe(503);
  });

  it("carries structured context instead of string-concatenated messages", () => {
    const err = new ValidationError("invalid_amount", "invalid amount.minor", {
      workspace_id: "ws_1",
      event_id: "evt_9",
      event_type: "payment",
      field: "amount.minor",
    });
    expect(err.context).toMatchObject({
      workspace_id: "ws_1",
      event_id: "evt_9",
      event_type: "payment",
      field: "amount.minor",
    });
    // The message stays stable/groupable — the varying parts live in context.
    expect(err.message).toBe("invalid amount.minor");
  });

  it("serializes to a machine-readable shape", () => {
    const err = new DataRejectedError("check_violation", "boom", { workspace_id: "ws_1" });
    expect(err.toJSON()).toMatchObject({
      name: "DataRejectedError",
      code: "check_violation",
      message: "boom",
      retryable: false,
      http_status: 422,
      context: { workspace_id: "ws_1" },
    });
  });
});

describe("fromPostgrestError", () => {
  it("classifies the dispute-status outage as a terminal client error with the value in context", () => {
    // The real one: every dispute rejected, surfaced only as an opaque string.
    const err = fromPostgrestError(
      { code: "22P02", message: 'invalid input value for enum financial_event_status: "lost"' },
      { workspace_id: "ws_1", event_id: "evt_1", event_type: "dispute", table: "financial_events" },
    );
    expect(err).toBeInstanceOf(DataRejectedError);
    expect(err.code).toBe("invalid_enum_value");
    expect(err.retryable).toBe(false); // retrying would never have helped
    expect(err.httpStatus).toBe(422);
    expect(err.context).toMatchObject({
      pg_enum: "financial_event_status",
      rejected_value: "lost",
      pg_code: "22P02",
      workspace_id: "ws_1",
      event_id: "evt_1",
      event_type: "dispute",
      table: "financial_events",
    });
  });

  it("maps constraint violations to terminal data-rejected errors", () => {
    const cases: [string, string][] = [
      ["23502", "not_null_violation"],
      ["23503", "foreign_key_violation"],
      ["23505", "unique_violation"],
      ["23514", "check_violation"],
      ["22003", "value_out_of_range"],
      ["22P02", "invalid_field_value"],
    ];
    for (const [pg, code] of cases) {
      const err = fromPostgrestError({ code: pg, message: "nope" });
      expect(err, pg).toBeInstanceOf(DataRejectedError);
      expect(err.code, pg).toBe(code);
      expect(err.retryable, pg).toBe(false);
    }
  });

  it("maps connection/resource failures to retryable transient errors", () => {
    for (const pg of ["08006", "08003", "53300", "57P01", "57P03", "40001", "40P01", "57014"]) {
      const err = fromPostgrestError({ code: pg, message: "db is having a moment" });
      expect(err, pg).toBeInstanceOf(TransientError);
      expect(err.retryable, pg).toBe(true);
      expect(err.httpStatus, pg).toBe(503);
    }
  });

  it("maps schema/permission failures to internal errors — the caller cannot fix those", () => {
    for (const pg of ["42P01", "42703", "42501"]) {
      const err = fromPostgrestError({ code: pg, message: "relation does not exist" });
      expect(err, pg).toBeInstanceOf(InternalError);
      expect(err.code, pg).toBe("schema_error");
    }
  });

  it("defaults an unknown database failure to retryable", () => {
    // Retry is the cheaper mistake: a wrongly-terminal error loses a money
    // event, a wrongly-retryable one costs a few retries and a DLQ entry.
    const err = fromPostgrestError({ message: "socket hang up" });
    expect(err).toBeInstanceOf(TransientError);
    expect(err.retryable).toBe(true);
  });

  it("merges the pg code into the caller's context", () => {
    const err = fromPostgrestError(
      { code: "23502", message: "null value", details: "column amount_minor" },
      { workspace_id: "ws_1", table: "financial_events" },
    );
    expect(err.context).toMatchObject({
      workspace_id: "ws_1",
      table: "financial_events",
      pg_code: "23502",
      pg_details: "column amount_minor",
    });
  });
});

describe("toFinError / isRetryable / errorBody", () => {
  it("passes an existing AngelaError through untouched", () => {
    const original = new ValidationError("invalid_json", "invalid JSON");
    expect(toFinError(original)).toBe(original);
  });

  it("wraps an unknown throw as a retryable internal error", () => {
    const err = toFinError(new Error("kaboom"), { workspace_id: "ws_1" });
    expect(err).toBeInstanceOf(InternalError);
    expect(err.code).toBe("internal_error");
    expect(err.message).toBe("kaboom");
    expect(err.context).toMatchObject({ workspace_id: "ws_1" });
    expect(isRetryable(err)).toBe(true);
  });

  it("builds an error body carrying the code and request_id", () => {
    const body = errorBody(new AuthError("invalid_api_key", "invalid or revoked API key"), "req_abc");
    expect(body).toEqual({
      error: "invalid or revoked API key",
      code: "invalid_api_key",
      retryable: false,
      request_id: "req_abc",
    });
  });
});
