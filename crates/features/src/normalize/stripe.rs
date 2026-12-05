//! Stripe event payload → canonical `financial_events` row. Payments
//! canonicalize on the CHARGE id so refunds link back via `parent_external_id`
//! and the ledger matches on one id. Amounts are already integer minor units in
//! Stripe; kept positive, direction carried by the event type.

use chrono::{DateTime, FixedOffset, Utc};
use serde_json::Value;

use crate::entities::{FinancialEventStatus as Status, FinancialEventType as Kind};

#[derive(Debug, Clone, PartialEq)]
pub struct CanonicalRow {
    pub event_type: Kind,
    pub external_id: String,
    pub parent_external_id: Option<String>,
    pub amount_minor: i64,
    pub currency: String,
    pub status: Status,
    pub occurred_at: DateTime<FixedOffset>,
}

fn at(unix_seconds: Option<i64>) -> DateTime<FixedOffset> {
    DateTime::<Utc>::from_timestamp(unix_seconds.unwrap_or(0), 0)
        .unwrap_or_default()
        .fixed_offset()
}

fn str_of<'a>(obj: &'a Value, key: &str) -> Option<&'a str> {
    obj.get(key).and_then(Value::as_str)
}

fn int_of(obj: &Value, key: &str) -> Option<i64> {
    obj.get(key).and_then(Value::as_i64)
}

fn currency(obj: &Value) -> String {
    str_of(obj, "currency").unwrap_or("").to_lowercase()
}

fn charge_status(obj: &Value) -> Status {
    if obj.get("refunded").and_then(Value::as_bool) == Some(true) {
        return Status::Refunded;
    }
    if int_of(obj, "amount_refunded").unwrap_or(0) > 0 {
        return Status::PartiallyRefunded;
    }
    match str_of(obj, "status") {
        Some("succeeded") => Status::Succeeded,
        Some("failed") => Status::Failed,
        _ => Status::Pending,
    }
}

fn pi_status(status: Option<&str>) -> Status {
    match status {
        Some("succeeded") => Status::Succeeded,
        Some("canceled") => Status::Canceled,
        _ => Status::Pending,
    }
}

fn refund_status(status: Option<&str>) -> Status {
    match status {
        Some("succeeded") => Status::Succeeded,
        Some("failed") => Status::Failed,
        Some("canceled") => Status::Canceled,
        _ => Status::Pending,
    }
}

/// The canonical row, or `None` for an event type we don't reconcile.
pub fn normalize_stripe_event(payload: &Value) -> Option<CanonicalRow> {
    let obj = payload
        .get("data")?
        .get("object")
        .filter(|o| o.is_object())?;
    let id = || str_of(obj, "id").unwrap_or("").to_owned();
    match str_of(obj, "object")? {
        "charge" => Some(CanonicalRow {
            event_type: Kind::Payment,
            external_id: id(),
            parent_external_id: None,
            amount_minor: int_of(obj, "amount").unwrap_or(0),
            currency: currency(obj),
            status: charge_status(obj),
            occurred_at: at(int_of(obj, "created")),
        }),
        "payment_intent" => Some(CanonicalRow {
            event_type: Kind::Payment,
            external_id: str_of(obj, "latest_charge").map_or_else(id, str::to_owned),
            parent_external_id: None,
            amount_minor: int_of(obj, "amount_received")
                .or_else(|| int_of(obj, "amount"))
                .unwrap_or(0),
            currency: currency(obj),
            status: pi_status(str_of(obj, "status")),
            occurred_at: at(int_of(obj, "created")),
        }),
        "refund" => Some(CanonicalRow {
            event_type: Kind::Refund,
            external_id: id(),
            parent_external_id: str_of(obj, "charge")
                .or_else(|| str_of(obj, "payment_intent"))
                .map(str::to_owned),
            amount_minor: int_of(obj, "amount").unwrap_or(0),
            currency: currency(obj),
            status: refund_status(str_of(obj, "status")),
            occurred_at: at(int_of(obj, "created")),
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_a_charge_succeeded_to_a_payment_on_the_charge_id() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../fixtures/stripe-charge-succeeded.json"
        ))
        .unwrap();
        let row = normalize_stripe_event(&fixture).unwrap();
        assert_eq!(row.event_type, Kind::Payment);
        assert_eq!(row.external_id, "ch_test_1");
        assert_eq!(row.parent_external_id, None);
        assert_eq!(row.amount_minor, 2000);
        assert_eq!(row.currency, "usd");
        assert_eq!(row.status, Status::Succeeded);
        assert_eq!(row.occurred_at.to_rfc3339(), "2024-07-12T00:00:00+00:00");
    }

    #[test]
    fn prefers_latest_charge_for_a_payment_intent() {
        let p = json!({"data": {"object": {"object": "payment_intent", "id": "pi_1",
            "latest_charge": "ch_9", "amount": 500, "amount_received": 450,
            "currency": "EUR", "status": "succeeded", "created": 1}}});
        let row = normalize_stripe_event(&p).unwrap();
        assert_eq!(
            (
                row.external_id.as_str(),
                row.amount_minor,
                row.currency.as_str()
            ),
            ("ch_9", 450, "eur")
        );
        let p = json!({"data": {"object": {"object": "payment_intent", "id": "pi_1", "status": "canceled"}}});
        let row = normalize_stripe_event(&p).unwrap();
        assert_eq!(
            (row.external_id.as_str(), row.status),
            ("pi_1", Status::Canceled)
        );
    }

    #[test]
    fn maps_a_refund_and_links_the_parent_charge() {
        let p = json!({"data": {"object": {"object": "refund", "id": "re_1", "charge": "ch_1",
            "amount": 700, "currency": "usd", "status": "succeeded", "created": 1720742400}}});
        let row = normalize_stripe_event(&p).unwrap();
        assert_eq!(row.event_type, Kind::Refund);
        assert_eq!(row.parent_external_id.as_deref(), Some("ch_1"));
        assert_eq!(row.status, Status::Succeeded);
    }

    #[test]
    fn marks_a_fully_refunded_charge_as_refunded() {
        let p = json!({"data": {"object": {"object": "charge", "id": "ch_1", "amount": 100,
            "refunded": true, "amount_refunded": 100, "status": "succeeded"}}});
        assert_eq!(normalize_stripe_event(&p).unwrap().status, Status::Refunded);
        let p = json!({"data": {"object": {"object": "charge", "id": "ch_1", "amount": 100,
            "amount_refunded": 30, "status": "succeeded"}}});
        assert_eq!(
            normalize_stripe_event(&p).unwrap().status,
            Status::PartiallyRefunded
        );
    }

    #[test]
    fn returns_none_for_unmappable_event_types() {
        assert_eq!(
            normalize_stripe_event(&json!({"data": {"object": {"object": "customer"}}})),
            None
        );
        assert_eq!(normalize_stripe_event(&json!({})), None);
    }

    fn object(o: Value) -> Option<CanonicalRow> {
        normalize_stripe_event(&json!({"data": {"object": o}}))
    }

    #[test]
    fn a_charges_status_table() {
        for (fields, status) in [
            (json!({"status": "succeeded"}), Status::Succeeded),
            (json!({"status": "failed"}), Status::Failed),
            (json!({"status": "pending"}), Status::Pending),
            (json!({}), Status::Pending),
            (
                json!({"status": "succeeded", "amount_refunded": 0}),
                Status::Succeeded,
            ),
            (
                json!({"status": "failed", "refunded": true}),
                Status::Refunded,
            ),
            (
                json!({"status": "succeeded", "refunded": false, "amount_refunded": 1}),
                Status::PartiallyRefunded,
            ),
        ] {
            let mut o = json!({"object": "charge", "id": "ch_1", "amount": 100});
            if let (Some(m), Some(extra)) = (o.as_object_mut(), fields.as_object()) {
                m.extend(extra.clone());
            }
            assert_eq!(object(o).map(|r| r.status), Some(status), "{fields}");
        }
    }

    #[test]
    fn a_payment_intents_status_and_amount_fallbacks() {
        for (status, expected) in [
            ("succeeded", Status::Succeeded),
            ("canceled", Status::Canceled),
            ("processing", Status::Pending),
            ("requires_payment_method", Status::Pending),
        ] {
            let row = object(json!({"object": "payment_intent", "id": "pi_1", "status": status}));
            assert_eq!(row.map(|r| r.status), Some(expected), "{status}");
        }
        let row = object(json!({"object": "payment_intent", "id": "pi_1", "amount": 900}));
        assert_eq!(
            row.map(|r| r.amount_minor),
            Some(900),
            "no amount_received ⇒ amount"
        );
        let row = object(
            json!({"object": "payment_intent", "id": "pi_1", "amount_received": 0, "amount": 900}),
        );
        assert_eq!(
            row.map(|r| r.amount_minor),
            Some(0),
            "received zero is zero"
        );
    }

    #[test]
    fn a_refunds_status_and_parent_fallbacks() {
        for (status, expected) in [
            ("succeeded", Status::Succeeded),
            ("failed", Status::Failed),
            ("canceled", Status::Canceled),
            ("pending", Status::Pending),
            ("requires_action", Status::Pending),
        ] {
            let row = object(json!({"object": "refund", "id": "re_1", "status": status}));
            assert_eq!(row.map(|r| r.status), Some(expected), "{status}");
        }
        let row = object(json!({"object": "refund", "id": "re_1", "payment_intent": "pi_1"}));
        assert_eq!(
            row.and_then(|r| r.parent_external_id).as_deref(),
            Some("pi_1")
        );
        let row = object(
            json!({"object": "refund", "id": "re_1", "charge": "ch_1", "payment_intent": "pi_1"}),
        );
        assert_eq!(
            row.and_then(|r| r.parent_external_id).as_deref(),
            Some("ch_1")
        );
        let row = object(json!({"object": "refund", "id": "re_1"}));
        assert_eq!(row.and_then(|r| r.parent_external_id), None);
    }

    #[test]
    fn missing_fields_read_as_zero_epoch_and_empty_and_currency_is_lowercased() {
        let row = object(json!({"object": "charge", "currency": "EUR"})).unwrap();
        assert_eq!(row.amount_minor, 0);
        assert_eq!(row.external_id, "");
        assert_eq!(row.currency, "eur");
        assert_eq!(row.occurred_at.to_rfc3339(), "1970-01-01T00:00:00+00:00");
        let row = object(json!({"object": "charge", "amount": "100"})).unwrap();
        assert_eq!(row.amount_minor, 0, "a string amount is not Stripe's");
    }

    #[test]
    fn stripe_objects_nothing_reconciles_yet_are_none() {
        for kind in [
            "dispute",
            "payout",
            "invoice",
            "subscription",
            "balance_transaction",
            "customer",
        ] {
            assert_eq!(
                object(json!({"object": kind, "id": "x_1", "amount": 1})),
                None,
                "{kind}"
            );
        }
        assert_eq!(
            normalize_stripe_event(&json!({"data": {"object": "charge"}})),
            None
        );
        assert_eq!(
            normalize_stripe_event(&json!({"data": {"object": {"id": "ch_1"}}})),
            None
        );
        assert_eq!(normalize_stripe_event(&json!({"data": null})), None);
        assert_eq!(normalize_stripe_event(&json!([])), None);
    }

    #[test]
    fn amounts_stay_positive_and_direction_is_the_type() {
        let refund = object(json!({"object": "refund", "id": "re_1", "amount": 500})).unwrap();
        assert_eq!(
            (refund.event_type, refund.amount_minor),
            (Kind::Refund, 500)
        );
        let charge = object(json!({"object": "charge", "id": "ch_1", "amount": 500})).unwrap();
        assert_eq!(
            (charge.event_type, charge.amount_minor),
            (Kind::Payment, 500)
        );
    }
}
