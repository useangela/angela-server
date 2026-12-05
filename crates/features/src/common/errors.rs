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

    #[test]
    fn each_class_fixes_its_status_name_and_retry_decision() {
        for (err, name, status, retryable) in [
            (
                AngelaError::validation("c", "m"),
                "ValidationError",
                400,
                false,
            ),
            (AngelaError::auth("c", "m"), "AuthError", 401, false),
            (
                AngelaError::data_rejected("c", "m"),
                "DataRejectedError",
                422,
                false,
            ),
            (
                AngelaError::transient("c", "m"),
                "TransientError",
                503,
                true,
            ),
            (AngelaError::internal("c", "m"), "InternalError", 500, true),
        ] {
            assert_eq!(err.status(), status, "{name}");
            assert_eq!(err.retryable(), retryable, "{name}");
            assert_eq!(err.to_json()["name"], name);
            assert_eq!(err.to_json()["http_status"], status);
            assert_eq!(err.body(None)["retryable"], retryable);
        }
    }

    #[test]
    fn only_a_validation_error_takes_another_client_status() {
        for status in [413, 422, 400] {
            assert_eq!(
                AngelaError::validation("c", "m")
                    .with_status(status)
                    .status(),
                status
            );
        }
        // Nothing turns a client error into a server one, or reclassifies
        // another class.
        for status in [401, 404, 429, 500, 503] {
            assert_eq!(
                AngelaError::validation("c", "m")
                    .with_status(status)
                    .status(),
                400
            );
        }
        assert_eq!(AngelaError::auth("c", "m").with_status(413).status(), 401);
        assert_eq!(
            AngelaError::transient("c", "m").with_status(400).status(),
            503
        );
        assert!(
            AngelaError::transient("c", "m")
                .with_status(400)
                .retryable()
        );
    }

    #[test]
    fn the_wire_body_never_carries_context_or_cause() {
        let e = AngelaError::data_rejected("check_violation", "rejected")
            .with("pg_column", "amount_minor")
            .caused_by("secret detail");
        let body = e.body(None);
        assert_eq!(
            body,
            json!({"error": "rejected", "code": "check_violation", "retryable": false})
        );
        assert!(!body.to_string().contains("secret detail"));
        assert_eq!(
            e.to_json()["cause"],
            "secret detail",
            "the log line keeps it"
        );
    }

    #[test]
    fn a_log_line_without_a_cause_has_no_cause_key() {
        let e = AngelaError::internal("internal_error", "x");
        assert!(e.to_json().get("cause").is_none());
    }

    #[test]
    fn an_unknown_enum_value_names_the_enum_and_the_value() {
        let e = AngelaError::invalid_enum(
            "financial_event_status",
            "chargeback_lost",
            &crate::ctx!("event_id" => "evt_1"),
        );
        assert_eq!(
            (e.code(), e.status(), e.retryable()),
            ("invalid_enum_value", 422, false)
        );
        assert_eq!(
            e.message(),
            "database rejected value for enum financial_event_status"
        );
        assert_eq!(e.context()["pg_code"], "22P02");
        assert_eq!(e.context()["pg_enum"], "financial_event_status");
        assert_eq!(e.context()["rejected_value"], "chargeback_lost");
        assert_eq!(e.context()["event_id"], "evt_1");
        assert_eq!(
            e.to_json()["cause"],
            "invalid input value for enum financial_event_status: \"chargeback_lost\""
        );
    }

    #[test]
    fn an_unreadable_timestamp_is_the_rejection_postgres_would_give() {
        let e = AngelaError::invalid_timestamp("occurred_at", "soon", &Context::new());
        assert_eq!((e.code(), e.status()), ("invalid_field_value", 422));
        assert_eq!(
            e.message(),
            "invalid input syntax for type timestamp with time zone: \"soon\""
        );
        assert_eq!(e.context()["pg_code"], "22007");
        assert_eq!(e.context()["pg_column"], "occurred_at");
    }

    #[test]
    fn a_known_error_survives_anyhow_unchanged() {
        let original = AngelaError::validation("batch_too_large", "too many")
            .with_status(413)
            .with("max", 1000_i64);
        let back = AngelaError::from_any(&anyhow::Error::new(original.clone()));
        assert_eq!(back.code(), "batch_too_large");
        assert_eq!(back.status(), 413);
        assert_eq!(back.context()["max"], 1000);
    }

    #[test]
    fn an_unsettled_savepoint_is_transient() {
        let e = AngelaError::from(nest_rs::database::AtomicError::Escaped);
        assert_eq!(
            (e.code(), e.status(), e.retryable()),
            ("db_error", 503, true)
        );
    }

    #[test]
    fn ctx_leaves_out_none_and_null() {
        let none: Option<String> = None;
        let c = crate::ctx!(
            "a" => "x",
            "b" => none,
            "c" => Value::Null,
            "d" => Some("y".to_owned()),
            "e" => 7_i64,
            "f" => 3_usize,
            "g" => uuid::Uuid::nil(),
        );
        assert_eq!(
            Value::Object(c),
            json!({"a": "x", "d": "y", "e": 7, "f": 3,
                   "g": "00000000-0000-0000-0000-000000000000"})
        );
    }

    #[test]
    fn the_display_is_the_stable_message() {
        let e = AngelaError::auth("invalid_api_key", "invalid or revoked API key")
            .with("key_prefix", "ag_sk_live_ABCDEFG");
        assert_eq!(e.to_string(), "invalid or revoked API key");
        assert_eq!(e.class(), Class::Auth);
    }
}
