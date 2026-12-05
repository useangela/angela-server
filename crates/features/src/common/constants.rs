//! Reference normalization and the stable per-problem dedupe keys.

use crate::entities::{IncidentSeverity, IncidentType};

/// Normalize a Stripe reference for matching: trim + lowercase. The raw value is
/// always kept in incident evidence.
pub fn norm_ref(reference: &str) -> String {
    reference.trim().to_lowercase()
}

pub fn norm_currency(currency: &str) -> String {
    currency.trim().to_lowercase()
}

/// Stable per-problem dedupe keys. Derived ONLY from the problem identity (rule +
/// reference), never from run id/timestamp, so repeated batch runs update one
/// incident row instead of duplicating.
pub mod dedupe_key {
    use super::norm_ref;

    pub fn payment_missing_ledger(ws: &str, reference: &str) -> String {
        format!("ml:{ws}:payment:{}", norm_ref(reference))
    }
    pub fn missing_refund(ws: &str, reference: &str) -> String {
        format!("mr:{ws}:refund:{}", norm_ref(reference))
    }
    pub fn duplicate_ledger(ws: &str, kind: &str, reference: &str) -> String {
        format!("dup:{ws}:{kind}:{}", norm_ref(reference))
    }
    pub fn amount_mismatch(ws: &str, kind: &str, reference: &str) -> String {
        format!("amt:{ws}:{kind}:{}", norm_ref(reference))
    }
    pub fn currency_mismatch(ws: &str, kind: &str, reference: &str) -> String {
        format!("ccy:{ws}:{kind}:{}", norm_ref(reference))
    }
    pub fn missing_dispute(ws: &str, reference: &str) -> String {
        format!("dsp:{ws}:dispute:{}", norm_ref(reference))
    }
    /// Keyed by period end: each missed cycle is its own incident, not one that
    /// silently re-opens.
    pub fn missing_subscription_charge(ws: &str, sub_ref: &str, period_end: &str) -> String {
        format!("sub:{ws}:{}:{period_end}", norm_ref(sub_ref))
    }
}

pub fn severity_of(kind: IncidentType) -> IncidentSeverity {
    match kind {
        IncidentType::PaymentMissingLedger
        | IncidentType::MissingRefund
        | IncidentType::AmountMismatch
        // A lost dispute the books never recorded is cash you no longer have but
        // still count — the same overstatement as a missing refund, plus a fee.
        | IncidentType::MissingDispute
        // Revenue you should have collected and didn't.
        | IncidentType::MissingSubscriptionCharge => IncidentSeverity::High,
        IncidentType::DuplicateLedger => IncidentSeverity::Medium,
        IncidentType::CurrencyMismatch => IncidentSeverity::Critical,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupe_keys_normalize_the_reference_only() {
        assert_eq!(
            dedupe_key::payment_missing_ledger("ws", "  CH_1 "),
            "ml:ws:payment:ch_1"
        );
        assert_eq!(
            dedupe_key::duplicate_ledger("ws", "refund", "Re_9"),
            "dup:ws:refund:re_9"
        );
        assert_eq!(
            dedupe_key::missing_subscription_charge("ws", "SUB_1", "2026-01-01T00:00:00.000Z"),
            "sub:ws:sub_1:2026-01-01T00:00:00.000Z"
        );
    }

    #[test]
    fn every_rule_has_its_own_key_space() {
        let keys = [
            dedupe_key::payment_missing_ledger("ws", "x"),
            dedupe_key::missing_refund("ws", "x"),
            dedupe_key::duplicate_ledger("ws", "payment", "x"),
            dedupe_key::amount_mismatch("ws", "payment", "x"),
            dedupe_key::currency_mismatch("ws", "payment", "x"),
            dedupe_key::missing_dispute("ws", "x"),
            dedupe_key::missing_subscription_charge("ws", "x", "2026-01-01"),
        ];
        let mut unique = keys.to_vec();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), keys.len(), "{keys:?}");
        assert!(keys.iter().all(|k| k.contains(":ws:")));
    }

    #[test]
    fn a_key_varies_with_the_workspace_and_the_kind_not_the_spelling() {
        assert_ne!(
            dedupe_key::amount_mismatch("ws_a", "payment", "ch_1"),
            dedupe_key::amount_mismatch("ws_b", "payment", "ch_1")
        );
        assert_ne!(
            dedupe_key::amount_mismatch("ws", "payment", "x_1"),
            dedupe_key::amount_mismatch("ws", "refund", "x_1")
        );
        assert_eq!(
            dedupe_key::missing_refund("ws", "RE_1\t"),
            dedupe_key::missing_refund("ws", " re_1")
        );
        assert_eq!(
            dedupe_key::currency_mismatch("w", "dispute", "DP_1"),
            "ccy:w:dispute:dp_1"
        );
        assert_eq!(
            dedupe_key::missing_dispute("w", "DP_1"),
            "dsp:w:dispute:dp_1"
        );
    }

    #[test]
    fn severities_rank_money_lost_over_bookkeeping_noise() {
        for (kind, severity) in [
            (IncidentType::PaymentMissingLedger, IncidentSeverity::High),
            (IncidentType::MissingRefund, IncidentSeverity::High),
            (IncidentType::AmountMismatch, IncidentSeverity::High),
            (IncidentType::MissingDispute, IncidentSeverity::High),
            (
                IncidentType::MissingSubscriptionCharge,
                IncidentSeverity::High,
            ),
            (IncidentType::DuplicateLedger, IncidentSeverity::Medium),
            (IncidentType::CurrencyMismatch, IncidentSeverity::Critical),
        ] {
            assert_eq!(severity_of(kind), severity, "{kind:?}");
        }
    }

    #[test]
    fn references_and_currencies_normalize_by_trim_and_lowercase_only() {
        assert_eq!(norm_ref("  Ch_ABC-1 "), "ch_abc-1");
        assert_eq!(
            norm_ref("ch 1"),
            "ch 1",
            "inner spaces are part of the reference"
        );
        assert_eq!(norm_currency(" USD\n"), "usd");
    }
}
