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

    #[test]
    fn text_reads_scalars_as_js_string_would_and_nothing_else() {
        assert_eq!(text(Some(&json!("x"))).as_deref(), Some("x"));
        assert_eq!(text(Some(&json!(12))).as_deref(), Some("12"));
        assert_eq!(text(Some(&json!(-1.5))).as_deref(), Some("-1.5"));
        assert_eq!(text(Some(&json!(true))).as_deref(), Some("true"));
        for absent in [json!(null), json!([1]), json!({"a": 1})] {
            assert_eq!(text(Some(&absent)), None, "{absent}");
        }
        assert_eq!(text(None), None);
    }

    #[test]
    fn truthiness_is_javascripts() {
        for (v, truthy_) in [
            (json!(""), false),
            (json!("0"), true),
            (json!(0), false),
            (json!(0.0), false),
            (json!(-1), true),
            (json!(false), false),
            (json!(true), true),
            (json!(null), false),
            (json!([]), true),
            (json!({}), true),
        ] {
            assert_eq!(truthy(Some(&v)), truthy_, "{v}");
        }
        assert!(!truthy(None));
    }

    #[test]
    fn the_amount_is_whole_minor_units_as_a_number_or_a_digit_string() {
        let minor = |m: Value| {
            let mut e = good();
            e["amount"]["minor"] = m;
            validate_event(&e, &Context::new()).map(|v| v.amount_minor)
        };
        assert_eq!(minor(json!("2000")).ok(), Some(2000));
        assert_eq!(minor(json!("-007")).ok(), Some(-7));
        assert_eq!(minor(json!(0)).ok(), Some(0));
        assert_eq!(minor(json!(i64::MAX)).ok(), Some(i64::MAX));
        for bad in [
            json!("+5"),
            json!("-"),
            json!(""),
            json!(" 5"),
            json!("5e2"),
            json!("1_000"),
            json!("9223372036854775808"),
            json!(1e3),
            json!(true),
            json!(null),
            json!([5]),
        ] {
            let err = minor(bad.clone()).expect_err("refused");
            assert_eq!(err.code(), "invalid_amount", "{bad}");
        }
        let mut e = good();
        e.as_object_mut().map(|m| m.remove("amount"));
        assert_eq!(code(e), "invalid_amount");
    }

    #[test]
    fn a_refused_amount_quotes_what_was_received() {
        let mut e = good();
        e["amount"]["minor"] = json!("12.50");
        let err = validate_event(&e, &Context::new()).unwrap_err();
        assert_eq!(err.context()["received"], "12.50");
        let mut e = good();
        e["amount"]["minor"] = json!(null);
        let err = validate_event(&e, &Context::new()).unwrap_err();
        assert_eq!(err.context()["received"], Value::Null);
    }

    #[test]
    fn the_anchor_is_the_idempotency_key_else_the_event_id_as_text() {
        let anchor = |idem: Option<Value>, event_id: Option<Value>| {
            let mut e = good();
            let m = e.as_object_mut().expect("an object");
            m.remove("event_id");
            if let Some(v) = idem {
                m.insert("idempotency_key".into(), v);
            }
            if let Some(v) = event_id {
                m.insert("event_id".into(), v);
            }
            validate_event(&e, &Context::new()).map(|v| v.anchor)
        };
        assert_eq!(
            anchor(Some(json!("k")), Some(json!("e"))).ok().as_deref(),
            Some("k")
        );
        assert_eq!(
            anchor(Some(json!(null)), Some(json!("e"))).ok().as_deref(),
            Some("e")
        );
        assert_eq!(anchor(None, Some(json!(42))).ok().as_deref(), Some("42"));
        // As the TS `??` read it: an empty key is present, and then refused.
        assert_eq!(
            anchor(Some(json!("")), Some(json!("e"))).map_err(|e| e.code()),
            Err("missing_idempotency_key")
        );
        assert_eq!(
            anchor(None, None).map_err(|e| e.code()),
            Err("missing_idempotency_key")
        );
    }

    #[test]
    fn every_kind_is_accepted_on_either_side_and_nothing_else() {
        for side in ["processor", "ledger"] {
            for kind in KINDS {
                let mut e = good();
                e["side"] = json!(side);
                e["event_type"] = json!(kind);
                let v = validate_event(&e, &Context::new()).expect(kind);
                assert_eq!(v.side.as_str(), side);
                assert_eq!(v.event_type, kind);
            }
        }
        for kind in ["Payment", "charge", "", "chargeback"] {
            let mut e = good();
            e["event_type"] = json!(kind);
            let err = validate_event(&e, &Context::new()).unwrap_err();
            assert_eq!(err.code(), "invalid_event_type");
            assert_eq!(err.context()["allowed"], json!(KINDS));
        }
    }

    #[test]
    fn the_checks_run_in_the_documented_order() {
        // An event wrong in every way is refused for its side first.
        let e = json!({"side": "x", "event_type": "y"});
        assert_eq!(code(e), "invalid_side");
        let e = json!({"side": "ledger", "event_type": "y"});
        assert_eq!(code(e), "invalid_event_type");
        let e = json!({"side": "ledger", "event_type": "refund"});
        assert_eq!(code(e), "missing_reference");
        let e = json!({"side": "ledger", "event_type": "refund", "reference": "r"});
        assert_eq!(code(e), "invalid_amount");
        let e = json!({"side": "ledger", "event_type": "refund", "reference": "r",
                       "amount": {"minor": 1}});
        assert_eq!(code(e), "missing_currency");
    }

    #[test]
    fn a_numeric_reference_and_an_explicit_source_are_kept() {
        let mut e = good();
        e["reference"] = json!(12345);
        e["source"] = json!("adyen");
        e["occurred_at"] = json!("2026-07-01T00:00:00Z");
        let v = validate_event(&e, &Context::new()).unwrap();
        assert_eq!(v.source, "adyen");
        assert_eq!(v.occurred_at.as_deref(), Some("2026-07-01T00:00:00Z"));
        let mut e = good();
        e["reference"] = json!(0);
        assert_eq!(
            code(e),
            "missing_reference",
            "0 is falsy, as in the TS check"
        );
    }

    #[test]
    fn the_error_context_names_the_event_and_keeps_the_callers_fields() {
        let mut e = good();
        e["side"] = json!(7);
        let err = validate_event(
            &e,
            &crate::ctx!("workspace_id" => "ws_1", "side" => "outer"),
        )
        .unwrap_err();
        assert_eq!(err.context()["received"], 7);
        assert_eq!(err.context()["side"], 7, "the event's own fields win");
        assert_eq!(err.context()["workspace_id"], "ws_1");
        assert_eq!(err.context()["event_type"], "payment");
    }

    #[test]
    fn a_batch_must_be_an_object_holding_an_events_array() {
        for raw in [
            &b"[]"[..],
            b"null",
            b"{\"events\": null}",
            b"{\"events\": \"x\"}",
            b"{\"Events\": [1]}",
        ] {
            assert_eq!(
                parse_batch(raw, 10).unwrap_err().code(),
                "empty_batch",
                "{raw:?}"
            );
        }
        let at_max = parse_batch(br#"{"events":[1,2]}"#, 2).unwrap();
        assert_eq!(at_max, [json!(1), json!(2)]);
        let err = parse_batch(b"{\"events\":[1,2,3]}", 2).unwrap_err();
        assert_eq!(err.context()["received"], 3);
        assert_eq!(err.context()["max"], 2);
        let err = parse_batch(b"\xff", 2).unwrap_err();
        assert_eq!(err.context()["bytes"], 1);
    }

    #[test]
    fn a_release_is_up_to_two_hundred_characters_on_one_line() {
        assert!(clean_release(Some(&json!("é".repeat(200)))).is_some());
        assert_eq!(clean_release(Some(&json!("é".repeat(201)))), None);
        assert_eq!(clean_release(Some(&json!("v1\nv2"))), None);
        assert_eq!(
            clean_release(Some(&json!("git sha 1a2b3c"))).as_deref(),
            Some("git sha 1a2b3c")
        );
        assert_eq!(clean_release(None), None);
    }
}
