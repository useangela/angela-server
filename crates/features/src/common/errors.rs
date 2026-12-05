//! Backend error taxonomy.
//!
//! The distinction that pays for itself is CLIENT (the caller must change
//! something) vs TRANSIENT (retrying is correct). The SDKs retry 5xx/429 and
//! treat 4xx as terminal, so `retryable` is derived from the status and can
//! never disagree with it: a client error marked retryable is an infinite
//! retry loop, a transient error marked terminal is a money event dropped.

use nest_rs::seaorm::RepoError;
use serde_json::{Map, Value, json};

/// Structured, machine-readable context. Never put secrets in here.
pub type Context = Map<String, Value>;

/// The class fixes the status family and the retry decision for every code in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// The envelope the caller sent is wrong (400, or 413/422 by code).
    Validation,
    /// Missing, malformed or revoked API key (401).
    Auth,
    /// The database refused data the caller supplied (422).
    DataRejected,
    /// We are degraded; retrying is correct (503).
    Transient,
    /// Our bug or misconfiguration; retryable because the SDKs retry 5xx anyway
    /// and the caller is holding a money event (500).
    Internal,
}

impl Class {
    fn name(self) -> &'static str {
        match self {
            Self::Validation => "ValidationError",
            Self::Auth => "AuthError",
            Self::DataRejected => "DataRejectedError",
            Self::Transient => "TransientError",
            Self::Internal => "InternalError",
        }
    }

    fn status(self) -> u16 {
        match self {
            Self::Validation => 400,
            Self::Auth => 401,
            Self::DataRejected => 422,
            Self::Transient => 503,
            Self::Internal => 500,
        }
    }
}

/// A classified failure: a stable `code` dashboards key off, a stable message,
/// and the varying parts in `context`.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct AngelaError {
    class: Class,
    code: &'static str,
    message: String,
    status: u16,
    context: Context,
    cause: Option<String>,
}

impl AngelaError {
    fn new(class: Class, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            class,
            code,
            message: message.into(),
            status: class.status(),
            context: Context::new(),
            cause: None,
        }
    }

    /// The envelope is wrong: `invalid_json`, `invalid_side`, `batch_too_large`, …
    pub fn validation(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(Class::Validation, code, message)
    }

    /// `missing_api_key`, `invalid_api_key`, `wrong_key_kind`.
    pub fn auth(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(Class::Auth, code, message)
    }

    /// `invalid_enum_value`, `check_violation`, `not_null_violation`, …
    pub fn data_rejected(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(Class::DataRejected, code, message)
    }

    /// `db_unavailable`, `db_timeout`, `db_conflict`, `db_error`, `upstream_unavailable`.
    pub fn transient(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(Class::Transient, code, message)
    }

    /// `internal_error`, `schema_error`, `config_error`, `invariant_violation`.
    pub fn internal(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(Class::Internal, code, message)
    }

    /// A validation failure answered with another client status (an oversized
    /// batch is a 413). Only a client status is accepted, so it stays terminal.
    #[must_use]
    pub fn with_status(mut self, status: u16) -> Self {
        if self.class == Class::Validation && matches!(status, 400 | 413 | 422) {
            self.status = status;
        }
        self
    }

    /// Adds one context field.
    #[must_use]
    pub fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.context.insert(key.to_owned(), value.into());
        self
    }

    /// Merges `context` under the fields already set.
    #[must_use]
    pub fn with_context(mut self, context: &Context) -> Self {
        for (k, v) in context {
            self.context.entry(k.clone()).or_insert_with(|| v.clone());
        }
        self
    }

    /// Records what caused this error, as text.
    #[must_use]
    pub fn caused_by(mut self, cause: impl Into<String>) -> Self {
        self.cause = Some(cause.into());
        self
    }

    pub fn class(&self) -> Class {
        self.class
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn status(&self) -> u16 {
        self.status
    }

    pub fn context(&self) -> &Context {
        &self.context
    }

    /// True iff retrying the identical request could plausibly succeed.
    pub fn retryable(&self) -> bool {
        self.status >= 500
    }

    /// The wire/log shape.
    pub fn to_json(&self) -> Value {
        let mut out = json!({
            "name": self.class.name(),
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable(),
            "http_status": self.status,
            "context": self.context,
        });
        if let (Some(cause), Some(map)) = (&self.cause, out.as_object_mut()) {
            map.insert("cause".into(), Value::String(cause.clone()));
        }
        out
    }

    /// The body handed back on an HTTP error. `error` stays a plain string for
    /// backwards compatibility; `code`/`retryable`/`request_id` are additive.
    pub fn body(&self, request_id: Option<&str>) -> Value {
        let mut body = json!({
            "error": self.message,
            "code": self.code,
            "retryable": self.retryable(),
        });
        if let (Some(id), Some(map)) = (request_id, body.as_object_mut()) {
            map.insert("request_id".into(), Value::String(id.to_owned()));
        }
        body
    }

    /// Classifies a data-layer failure. This is the single place the
    /// client/transient call is made for database failures. Anything unnamed is
    /// transient on purpose: an unknown failure wrongly called terminal loses a
    /// money event, one wrongly called transient costs a few retries.
    pub fn from_repo(err: &RepoError, context: &Context) -> Self {
        let said = nest_rs::core::error_message(err);
        let classified = match err {
            RepoError::UniqueViolation(d) => {
                Self::data_rejected("unique_violation", said.clone()).with("pg_code", d.sqlstate())
            }
            RepoError::ForeignKeyViolation(d) => {
                Self::data_rejected("foreign_key_violation", said.clone())
                    .with("pg_code", d.sqlstate())
            }
            RepoError::Rejected(d) => {
                let code = match d.sqlstate() {
                    "22001" | "22003" => "value_out_of_range",
                    "23502" => "not_null_violation",
                    "23514" => "check_violation",
                    _ => "invalid_field_value",
                };
                let mut e = Self::data_rejected(code, said.clone()).with("pg_code", d.sqlstate());
                if let Some(column) = d.column() {
                    e = e.with("pg_column", column);
                }
                e
            }
            RepoError::SerializationFailure(d) => {
                Self::transient("db_conflict", said.clone()).with("pg_code", d.sqlstate())
            }
            RepoError::QueryCanceled(d) => {
                Self::transient("db_timeout", said.clone()).with("pg_code", d.sqlstate())
            }
            _ => Self::transient("db_error", said.clone()),
        };
        classified.with_context(context)
    }

    /// A value the schema's enum has never heard of — the exact shape of the
    /// dispute-status outage. Terminal; the enum and the value are in the
    /// context. Checked before the write, so the database never sees it.
    pub fn invalid_enum(pg_enum: &'static str, value: &str, context: &Context) -> Self {
        Self::data_rejected(
            "invalid_enum_value",
            format!("database rejected value for enum {pg_enum}"),
        )
        .with_context(context)
        .with("pg_code", "22P02")
        .with("pg_enum", pg_enum)
        .with("rejected_value", value)
        .caused_by(format!(
            "invalid input value for enum {pg_enum}: \"{value}\""
        ))
    }

    /// A timestamp Postgres would refuse (22007), refused before the write.
    pub fn invalid_timestamp(column: &'static str, value: &str, context: &Context) -> Self {
        Self::data_rejected(
            "invalid_field_value",
            format!("invalid input syntax for type timestamp with time zone: \"{value}\""),
        )
        .with_context(context)
        .with("pg_code", "22007")
        .with("pg_column", column)
    }

    /// Normalizes anything thrown into an `AngelaError`.
    pub fn from_any(err: &anyhow::Error) -> Self {
        match err.downcast_ref::<Self>() {
            Some(known) => known.clone(),
            None => match err.downcast_ref::<RepoError>() {
                Some(repo) => Self::from_repo(repo, &Context::new()),
                None => {
                    Self::internal("internal_error", nest_rs::core::error_message(err.as_ref()))
                }
            },
        }
    }
}

/// Builds a [`Context`] from `key => value` pairs, dropping `None`s.
#[macro_export]
macro_rules! ctx {
    ($($k:literal => $v:expr),* $(,)?) => {{
        #[allow(unused_mut)]
        let mut m = $crate::common::Context::new();
        $( if let Some(v) = $crate::common::errors::opt_value($v) { m.insert($k.to_owned(), v); } )*
        m
    }};
}

/// A value for [`ctx!`]: `None` and JSON `null` are left out.
pub fn opt_value<T: Into<OptValue>>(v: T) -> Option<Value> {
    v.into().0
}

/// What [`ctx!`] accepts as a value.
pub struct OptValue(Option<Value>);

impl From<&str> for OptValue {
    fn from(v: &str) -> Self {
        Self(Some(Value::String(v.to_owned())))
    }
}
impl From<String> for OptValue {
    fn from(v: String) -> Self {
        Self(Some(Value::String(v)))
    }
}
impl From<&String> for OptValue {
    fn from(v: &String) -> Self {
        Self(Some(Value::String(v.clone())))
    }
}
impl From<Option<String>> for OptValue {
    fn from(v: Option<String>) -> Self {
        Self(v.map(Value::String))
    }
}
impl From<Option<&str>> for OptValue {
    fn from(v: Option<&str>) -> Self {
        Self(v.map(|s| Value::String(s.to_owned())))
    }
}
impl From<Value> for OptValue {
    fn from(v: Value) -> Self {
        Self(if v.is_null() { None } else { Some(v) })
    }
}
impl From<&Value> for OptValue {
    fn from(v: &Value) -> Self {
        Self(if v.is_null() { None } else { Some(v.clone()) })
    }
}
impl From<i64> for OptValue {
    fn from(v: i64) -> Self {
        Self(Some(Value::from(v)))
    }
}
impl From<usize> for OptValue {
    fn from(v: usize) -> Self {
        Self(Some(Value::from(v)))
    }
}
impl From<uuid::Uuid> for OptValue {
    fn from(v: uuid::Uuid) -> Self {
        Self(Some(Value::String(v.to_string())))
    }
}

impl From<nest_rs::database::AtomicError> for AngelaError {
    /// A savepoint the database would not settle: nothing in it stands, and a
    /// retry may well succeed.
    fn from(err: nest_rs::database::AtomicError) -> Self {
        Self::transient("db_error", nest_rs::core::error_message(&err))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retryable_and_status_never_disagree() {
        let all = [
            AngelaError::validation("invalid_side", "x"),
            AngelaError::validation("batch_too_large", "x").with_status(413),
            AngelaError::auth("invalid_api_key", "x"),
            AngelaError::data_rejected("invalid_enum_value", "x"),
            AngelaError::transient("db_unavailable", "x"),
            AngelaError::internal("internal_error", "x"),
        ];
        for err in all {
            assert_eq!(err.retryable(), err.status() >= 500, "{}", err.code());
        }
    }

    #[test]
    fn a_validation_error_cannot_be_given_a_server_status() {
        let e = AngelaError::validation("invalid_json", "x").with_status(503);
        assert_eq!(e.status(), 400);
        assert!(!e.retryable());
    }

    #[test]
    fn serializes_to_a_machine_readable_shape() {
        let e = AngelaError::data_rejected("check_violation", "boom").with("workspace_id", "ws_1");
        assert_eq!(
            e.to_json(),
            json!({
                "name": "DataRejectedError", "code": "check_violation", "message": "boom",
                "retryable": false, "http_status": 422, "context": {"workspace_id": "ws_1"},
            })
        );
    }

    #[test]
    fn the_error_body_carries_code_and_request_id() {
        let e = AngelaError::auth("invalid_api_key", "invalid or revoked API key");
        assert_eq!(
            e.body(Some("req_abc")),
            json!({"error": "invalid or revoked API key", "code": "invalid_api_key",
                   "retryable": false, "request_id": "req_abc"})
        );
    }

    #[test]
    fn an_unknown_failure_is_an_internal_retryable_error() {
        let e = AngelaError::from_any(&anyhow::anyhow!("kaboom"));
        assert_eq!(e.code(), "internal_error");
        assert!(e.retryable());
    }

    #[test]
    fn context_merges_under_fields_already_set() {
        let e = AngelaError::validation("invalid_amount", "invalid amount.minor")
            .with("field", "amount.minor")
            .with_context(&crate::ctx!("field" => "other", "event_id" => "evt_9"));
        assert_eq!(e.context()["field"], "amount.minor");
        assert_eq!(e.context()["event_id"], "evt_9");
    }
}
