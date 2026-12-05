//! Envelope validation for SDK events. Every failure here is terminal for the
//! caller — the payload is wrong and an identical retry fails identically. These
//! classifications are load-bearing: a validation error wrongly marked retryable
//! is an infinite SDK retry loop.

use serde_json::{Value, json};

use crate::common::{AngelaError, Context};

pub const KINDS: [&str; 5] = ["payment", "refund", "dispute", "payout", "subscription"];
pub const MAX_EVENTS: usize = 1000;
pub const MAX_CLIENT_EVENTS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Processor,
    Ledger,
}

impl Side {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Processor => "processor",
            Self::Ledger => "ledger",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedEvent {
    pub side: Side,
    pub event_type: String,
    pub anchor: String,
    pub source: String,
    pub currency: String,
    pub amount_minor: i64,
    /// The caller's `occurred_at`, verbatim; `None` ⇒ now.
    pub occurred_at: Option<String>,
}

/// Reads a field as a string the way JS's `String(x)` would for the scalars the
/// SDKs send (strings and numbers); anything else is absent.
pub fn text(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

/// JS truthiness of a field, as the TS checks read it.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(_) => true,
    }
}

/// The error context naming the event, with `extra` beneath it.
pub fn event_context(e: &Value, extra: &Context) -> Context {
    let mut ctx = extra.clone();
    for key in ["event_id", "event_type", "side"] {
        if let Some(v) = e.get(key).filter(|v| !v.is_null()) {
            ctx.insert(key.to_owned(), v.clone());
        }
    }
    ctx
}

pub fn validate_event(e: &Value, context: &Context) -> Result<ValidatedEvent, AngelaError> {
    let ctx = event_context(e, context);
    let refuse = |code: &'static str, message: &str, field: &str| {
        AngelaError::validation(code, message)
            .with("field", field)
            .with_context(&ctx)
    };

    let side = match e.get("side").and_then(Value::as_str) {
        Some("processor") => Side::Processor,
        Some("ledger") => Side::Ledger,
        _ => {
            return Err(refuse("invalid_side", "invalid side", "side")
                .with("received", e.get("side").cloned().unwrap_or(Value::Null)));
        }
    };
    let event_type = match e.get("event_type").and_then(Value::as_str) {
        Some(t) if KINDS.contains(&t) => t.to_owned(),
        _ => {
            return Err(
                refuse("invalid_event_type", "invalid event_type", "event_type")
                    .with(
                        "received",
                        e.get("event_type").cloned().unwrap_or(Value::Null),
                    )
                    .with("allowed", json!(KINDS)),
            );
        }
    };
    if !truthy(e.get("reference")) {
        return Err(refuse(
            "missing_reference",
            "missing reference",
            "reference",
        ));
    }
    let minor = e
        .get("amount")
        .and_then(|a| a.get("minor"))
        .filter(|v| !v.is_null());
    let amount_minor = minor
        .and_then(|m| text(Some(m)))
        .filter(|s| {
            let digits = s.strip_prefix('-').unwrap_or(s);
            !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
        })
        .and_then(|s| s.parse::<i64>().ok());
    let Some(amount_minor) = amount_minor else {
        return Err(refuse(
            "invalid_amount",
            "invalid amount.minor (integer minor units required)",
            "amount.minor",
        )
        .with(
            "received",
            minor
                .and_then(|m| text(Some(m)))
                .map_or(Value::Null, Value::String),
        ));
    };
    let currency = text(e.get("amount").and_then(|a| a.get("currency")))
        .unwrap_or_default()
        .to_lowercase();
    if currency.is_empty() {
        return Err(refuse(
            "missing_currency",
            "missing amount.currency",
            "amount.currency",
        ));
    }
    let anchor = [e.get("idempotency_key"), e.get("event_id")]
        .into_iter()
        .find_map(|v| v.filter(|v| !v.is_null()).and_then(|v| text(Some(v))))
        .filter(|s| !s.is_empty());
    let Some(anchor) = anchor else {
        return Err(refuse(
            "missing_idempotency_key",
            "missing idempotency_key",
            "idempotency_key",
        ));
    };

    let source = text(e.get("source")).unwrap_or_else(|| {
        match side {
            Side::Ledger => "ledger.internal",
            Side::Processor => "custom",
        }
        .to_owned()
    });
    Ok(ValidatedEvent {
        side,
        event_type,
        anchor,
        source,
        currency,
        amount_minor,
        occurred_at: text(e.get("occurred_at")),
    })
}

/// The envelope `{ "events": [...] }`, bounded by `max`.
pub fn parse_batch(raw: &[u8], max: usize) -> Result<Vec<Value>, AngelaError> {
    let payload: Value = serde_json::from_slice(raw).map_err(|_| {
        AngelaError::validation("invalid_json", "invalid JSON").with("bytes", raw.len())
    })?;
    let events = match payload.get("events") {
        Some(Value::Array(events)) => events.clone(),
        _ => Vec::new(),
    };
    if events.is_empty() {
        return Err(AngelaError::validation("empty_batch", "no events"));
    }
    if events.len() > max {
        return Err(AngelaError::validation(
            "batch_too_large",
            format!("too many events (max {max})"),
        )
        .with("received", events.len())
        .with("max", max)
        .with_status(413));
    }
    Ok(events)
}

/// Release labels are free-form (git SHA, "v2.3.0") but bounded so they stay
/// usable as a display value.
pub fn clean_release(raw: Option<&Value>) -> Option<String> {
    let v = raw?.as_str()?.trim();
    let bad = v.is_empty() || v.chars().count() > 200 || v.contains(['\n', '\t']);
    (!bad).then(|| v.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good() -> Value {
        json!({
            "side": "processor", "event_type": "payment", "reference": "ch_1",
            "amount": {"minor": 2000, "currency": "USD"}, "event_id": "evt_1",
        })
    }

    fn code(e: Value) -> &'static str {
        validate_event(&e, &Context::new()).unwrap_err().code()
    }

    #[test]
    fn classifies_every_envelope_failure_as_a_terminal_client_error_with_context() {
        let mut e = good();
        e["side"] = json!("bank");
        assert_eq!(code(e), "invalid_side");
        let mut e = good();
        e["event_type"] = json!("chargeback");
        assert_eq!(code(e), "invalid_event_type");
        let mut e = good();
        e["reference"] = json!("");
        assert_eq!(code(e), "missing_reference");
        let mut e = good();
        e["amount"]["minor"] = json!("12.50");
        assert_eq!(code(e), "invalid_amount");
        let mut e = good();
        e["amount"]["currency"] = Value::Null;
        assert_eq!(code(e), "missing_currency");
        let mut e = good();
        e.as_object_mut().unwrap().remove("event_id");
        assert_eq!(code(e), "missing_idempotency_key");

        let mut e = good();
        e["amount"]["minor"] = json!(1.5);
        let err = validate_event(&e, &crate::ctx!("workspace_id" => "ws_1")).unwrap_err();
        assert!(!err.retryable());
        assert_eq!(err.status(), 400);
        assert_eq!(err.context()["field"], "amount.minor");
        assert_eq!(err.context()["event_id"], "evt_1");
        assert_eq!(err.context()["workspace_id"], "ws_1");
    }

    #[test]
    fn normalizes_a_valid_envelope() {
        let v = validate_event(&good(), &Context::new()).unwrap();
        assert_eq!(v.side, Side::Processor);
        assert_eq!(v.anchor, "evt_1");
        assert_eq!(v.source, "custom");
        assert_eq!(v.currency, "usd");
        assert_eq!(v.amount_minor, 2000);

        let mut e = good();
        e["side"] = json!("ledger");
        e["idempotency_key"] = json!("idem_9");
        e["amount"]["minor"] = json!("-150");
        let v = validate_event(&e, &Context::new()).unwrap();
        assert_eq!(
            (v.source.as_str(), v.anchor.as_str(), v.amount_minor),
            ("ledger.internal", "idem_9", -150)
        );
    }

    #[test]
    fn a_batch_is_bounded_and_an_oversized_one_is_a_terminal_413() {
        assert_eq!(parse_batch(b"{", 10).unwrap_err().code(), "invalid_json");
        assert_eq!(
            parse_batch(br#"{"events":[]}"#, 10).unwrap_err().code(),
            "empty_batch"
        );
        let big = parse_batch(br#"{"events":[1,2,3]}"#, 2).unwrap_err();
        assert_eq!(
            (big.code(), big.status(), big.retryable()),
            ("batch_too_large", 413, false)
        );
        assert_eq!(parse_batch(br#"{"events":[1]}"#, 2).unwrap().len(), 1);
    }

    #[test]
    fn releases_are_bounded_labels() {
        assert_eq!(
            clean_release(Some(&json!(" v2.3.0 "))).as_deref(),
            Some("v2.3.0")
        );
        assert_eq!(clean_release(Some(&json!("a\tb"))), None);
        assert_eq!(clean_release(Some(&json!(""))), None);
        assert_eq!(clean_release(Some(&json!(3))), None);
    }
}
