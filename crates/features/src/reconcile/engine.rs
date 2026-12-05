//! Deterministic batch reconciliation. Hash-join: index the ledger once, then a
//! single pass over events — O(E + L). Pure: all time and config come in through
//! [`EngineOptions`]. Emits incidents; the caller persists them keyed by
//! `dedupe_key`, so repeated runs never duplicate.

use std::collections::HashMap;

use chrono::{DateTime, FixedOffset, SecondsFormat, TimeDelta};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::common::constants::{dedupe_key, norm_currency, norm_ref, severity_of};
use crate::common::money::display_amount;
use crate::entities::{
    FinancialEventStatus as Status, FinancialEventType as Kind, IncidentSeverity, IncidentType,
    financial_event, ledger_entry, subscription,
};

pub type Event = financial_event::Model;
pub type Ledger = ledger_entry::Model;
pub type Subscription = subscription::Model;

#[derive(Debug, Clone, PartialEq)]
pub struct NewIncident {
    pub kind: IncidentType,
    pub severity: IncidentSeverity,
    pub dedupe_key: String,
    pub financial_event_id: Option<Uuid>,
    pub ledger_entry_id: Option<Uuid>,
    pub subject_external_id: String,
    pub evidence: Value,
}

#[derive(Debug, Default)]
pub struct EngineResult {
    pub incidents: Vec<NewIncident>,
    /// Matched clean → set `reconciled_at`.
    pub clean_event_ids: Vec<Uuid>,
    /// Produced a mismatch → keep `reconciled_at` null.
    pub incident_event_ids: Vec<Uuid>,
}

/// Amount-match policy for Rule 4. The default is exact equality. Relaxations
/// suppress structural false positives without hiding real drift:
///   - `fee_net`: the ledger booked net-of-fee, so gross − fee == ledger.
///   - tolerance: allow |delta| ≤ max(min_minor, bps · larger side) for FX rounding.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct AmountPolicy {
    pub tolerance_bps: f64,
    pub tolerance_min_minor: i64,
    pub fee_net: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchReason {
    Exact,
    FeeNet,
    Tolerance,
    Mismatch,
}

/// Which relaxation matched, and the signed residual.
pub fn amounts_reconcile(ev: &Event, lg: &Ledger, policy: &AmountPolicy) -> (MatchReason, i64) {
    let diff = ev.amount_minor - lg.amount_minor;
    if diff == 0 {
        return (MatchReason::Exact, 0);
    }
    if policy.fee_net
        && ev
            .fee_minor
            .is_some_and(|fee| ev.amount_minor - fee == lg.amount_minor)
    {
        return (MatchReason::FeeNet, 0);
    }
    if policy.tolerance_bps > 0.0 || policy.tolerance_min_minor > 0 {
        let base = ev.amount_minor.abs().max(lg.amount_minor.abs());
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_precision_loss,
            reason = "a tolerance in minor units, rounded as the TS engine rounded it"
        )]
        let by_bps = (base as f64 * policy.tolerance_bps / 10_000.0).round() as i64;
        if diff.abs() <= policy.tolerance_min_minor.max(by_bps) {
            return (MatchReason::Tolerance, diff);
        }
    }
    (MatchReason::Mismatch, diff)
}

pub struct EngineOptions<'a> {
    pub workspace_id: &'a str,
    pub now: DateTime<FixedOffset>,
    pub grace_period: TimeDelta,
    pub amount_policy: AmountPolicy,
    /// Recurring billing containers, for the missed-charge rule.
    pub subscriptions: &'a [Subscription],
}

/// Only settled money is reconcilable. Pending/failed/canceled legitimately
/// aren't booked, so they are never "missing".
pub fn is_settled(ev: &Event) -> bool {
    match ev.event_type {
        Kind::Payment => matches!(
            ev.status,
            Status::Succeeded | Status::Refunded | Status::PartiallyRefunded
        ),
        // Only a LOST dispute is settled money-out: a won one returned the funds
        // and an open one hasn't moved anything.
        Kind::Dispute => ev.status == Status::Lost,
        Kind::Refund => ev.status == Status::Succeeded,
    }
}

/// A timestamp as Postgres prints it (and so as the TS services, reading it
/// through PostgREST, wrote it into dedupe keys and evidence).
pub fn iso(t: &DateTime<FixedOffset>) -> String {
    t.to_rfc3339_opts(SecondsFormat::AutoSi, false)
}

fn side_of(ev: &Event) -> Value {
    json!({
        "external_id": ev.external_id,
        "amount_minor": ev.amount_minor,
        "currency": ev.currency,
        "occurred_at": iso(&ev.occurred_at),
        "status": ev.status.as_str(),
    })
}

fn ledger_side_of(lg: &Ledger) -> Value {
    json!({
        "id": lg.id,
        "external_ref": lg.external_ref,
        "amount_minor": lg.amount_minor,
        "currency": lg.currency,
        "occurred_at": iso(&lg.occurred_at),
        "source_row_num": lg.source_row_num,
    })
}

fn with(mut side: Value, key: &str, value: Option<&String>) -> Value {
    if let Some(map) = side.as_object_mut() {
        map.insert(
            key.to_owned(),
            value.map_or(Value::Null, |v| Value::String(v.clone())),
        );
    }
    side
}

fn incident(
    kind: IncidentType,
    dedupe_key: String,
    ev: Option<&Event>,
    lg: Option<&Ledger>,
    subject: &str,
    evidence: Value,
) -> NewIncident {
    NewIncident {
        kind,
        severity: severity_of(kind),
        dedupe_key,
        financial_event_id: ev.map(|e| e.id),
        ledger_entry_id: lg.map(|l| l.id),
        subject_external_id: subject.to_owned(),
        evidence,
    }
}

fn missing(ws: &str, ev: &Event) -> NewIncident {
    let amount = display_amount(ev.amount_minor, &ev.currency);
    match ev.event_type {
        // Rule 1 — payment exists, no ledger entry.
        Kind::Payment => incident(
            IncidentType::PaymentMissingLedger,
            dedupe_key::payment_missing_ledger(ws, &ev.external_id),
            Some(ev),
            None,
            &ev.external_id,
            json!({
                "rule": "payment_missing_ledger",
                "stripe": side_of(ev),
                "ledger": null,
                "message": format!("Stripe payment {} ({amount}) has no ledger entry.", ev.external_id),
            }),
        ),
        // Rule 6 — a lost dispute the ledger never booked: cash you no longer
        // have but still count.
        Kind::Dispute => incident(
            IncidentType::MissingDispute,
            dedupe_key::missing_dispute(ws, &ev.external_id),
            Some(ev),
            None,
            &ev.external_id,
            json!({
                "rule": "missing_dispute",
                "stripe": with(side_of(ev), "disputed_charge", ev.parent_external_id.as_ref()),
                "ledger": null,
                "message": format!(
                    "Lost dispute {} ({amount}) has no ledger entry — the loss is unrecorded.",
                    ev.external_id
                ),
            }),
        ),
        // Rule 3 — refund exists, no ledger refund.
        Kind::Refund => incident(
            IncidentType::MissingRefund,
            dedupe_key::missing_refund(ws, &ev.external_id),
            Some(ev),
            None,
            &ev.external_id,
            json!({
                "rule": "missing_refund",
                "stripe": with(side_of(ev), "refunded_charge", ev.parent_external_id.as_ref()),
                "ledger": null,
                "message": format!("Stripe refund {} ({amount}) has no ledger refund entry.", ev.external_id),
            }),
        ),
    }
}

fn duplicate(ws: &str, rows: &[&Ledger]) -> NewIncident {
    let first = rows[0];
    incident(
        IncidentType::DuplicateLedger,
        dedupe_key::duplicate_ledger(ws, first.entry_type.as_str(), &first.external_ref),
        None,
        Some(first),
        &first.external_ref,
        json!({
            "rule": "duplicate_ledger",
            "external_ref": first.external_ref,
            "entry_type": first.entry_type.as_str(),
            "count": rows.len(),
            "ledger_entry_ids": rows.iter().map(|r| r.id).collect::<Vec<_>>(),
            "rows": rows.iter().map(|r| json!({
                "id": r.id,
                "amount_minor": r.amount_minor,
                "currency": r.currency,
                "occurred_at": iso(&r.occurred_at),
            })).collect::<Vec<_>>(),
            "message": format!("Reference {} appears {}x in the ledger.", first.external_ref, rows.len()),
        }),
    )
}

fn subscription_missed(
    ws: &str,
    sub: &Subscription,
    period_end: &DateTime<FixedOffset>,
) -> NewIncident {
    let end = iso(period_end);
    NewIncident {
        kind: IncidentType::MissingSubscriptionCharge,
        severity: severity_of(IncidentType::MissingSubscriptionCharge),
        dedupe_key: dedupe_key::missing_subscription_charge(ws, &sub.external_id, &end),
        financial_event_id: None,
        ledger_entry_id: None,
        subject_external_id: sub.external_id.clone(),
        evidence: json!({
            "rule": "missing_subscription_charge",
            "subscription": {
                "id": sub.id,
                "external_id": sub.external_id,
                "status": sub.status,
                "interval": sub.interval,
                "amount_minor": sub.amount_minor,
                "currency": sub.currency,
                "current_period_start": sub.current_period_start.as_ref().map(iso),
                "current_period_end": end,
            },
            "expected_minor": sub.amount_minor,
            "message": format!(
                "Subscription {} ({}/{}) is {} but its period ended {end} with no charge — uncollected revenue.",
                sub.external_id,
                display_amount(sub.amount_minor, &sub.currency),
                sub.interval.as_deref().unwrap_or("period"),
                sub.status,
            ),
        }),
    }
}

pub fn reconcile(events: &[Event], ledgers: &[Ledger], opts: &EngineOptions<'_>) -> EngineResult {
    let ws = opts.workspace_id;
    let policy = opts.amount_policy;
    let mut out = EngineResult::default();

    // Index the ledger by (type | normalized ref), keeping file order.
    let mut order: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, Vec<&Ledger>> = HashMap::new();
    for lg in ledgers {
        let k = format!("{}|{}", lg.entry_type.as_str(), norm_ref(&lg.external_ref));
        by_key
            .entry(k.clone())
            .or_insert_with(|| {
                order.push(k);
                Vec::new()
            })
            .push(lg);
    }

    // Rule 2 — duplicate ledger entries (independent of any Stripe event).
    for k in &order {
        if let Some(rows) = by_key.get(k).filter(|rows| rows.len() > 1) {
            out.incidents.push(duplicate(ws, rows));
        }
    }

    // Timing guards for "missing" rules: flag only when both sides had a fair
    // chance to exist.
    let ledger_exists = !ledgers.is_empty();
    let coverage = ledgers.iter().map(|l| l.occurred_at).max();
    let cutoff = opts.now - opts.grace_period;

    for ev in events.iter().filter(|ev| is_settled(ev)) {
        let key = format!("{}|{}", ev.event_type.as_str(), norm_ref(&ev.external_id));
        let Some(lg) = by_key.get(&key).and_then(|rows| rows.first().copied()) else {
            let suppressed = !ledger_exists // guard 1: no ledger imported yet
                || ev.occurred_at > cutoff // guard 2: grace period
                || coverage.is_some_and(|c| ev.occurred_at > c); // guard 3: coverage watermark
            if !suppressed {
                out.incidents.push(missing(ws, ev));
                out.incident_event_ids.push(ev.id);
            }
            continue;
        };

        let kind = ev.event_type.as_str();
        if norm_currency(&lg.currency) != norm_currency(&ev.currency) {
            // Rule 5 — currency mismatch (takes precedence; amounts not comparable).
            out.incidents.push(incident(
                IncidentType::CurrencyMismatch,
                dedupe_key::currency_mismatch(ws, kind, &ev.external_id),
                Some(ev),
                Some(lg),
                &ev.external_id,
                json!({
                    "rule": "currency_mismatch",
                    "stripe": side_of(ev),
                    "ledger": ledger_side_of(lg),
                    "message": format!(
                        "Currency differs for {}: Stripe {} vs ledger {}.",
                        ev.external_id,
                        ev.currency.to_uppercase(),
                        lg.currency.to_uppercase()
                    ),
                }),
            ));
            out.incident_event_ids.push(ev.id);
            continue;
        }
        match amounts_reconcile(ev, lg, &policy) {
            (MatchReason::Mismatch, delta) => {
                // Rule 4 — amount mismatch.
                out.incidents.push(incident(
                    IncidentType::AmountMismatch,
                    dedupe_key::amount_mismatch(ws, kind, &ev.external_id),
                    Some(ev),
                    Some(lg),
                    &ev.external_id,
                    json!({
                        "rule": "amount_mismatch",
                        "stripe": side_of(ev),
                        "ledger": ledger_side_of(lg),
                        "delta_minor": delta,
                        "match_policy": {
                            "toleranceBps": policy.tolerance_bps,
                            "toleranceMinMinor": policy.tolerance_min_minor,
                            "feeNet": policy.fee_net,
                        },
                        "message": format!(
                            "Amount differs for {}: Stripe {} vs ledger {}.",
                            ev.external_id,
                            display_amount(ev.amount_minor, &ev.currency),
                            display_amount(lg.amount_minor, &lg.currency)
                        ),
                    }),
                ));
                out.incident_event_ids.push(ev.id);
            }
            // Exact, or reconciled under fee-net / tolerance — clean.
            _ => out.clean_event_ids.push(ev.id),
        }
    }

    // Rule 7 — a subscription whose billing period ended with no charge. The one
    // rule that isn't two-sided: the defect IS the absence.
    for sub in opts.subscriptions {
        // Canceled/paused legitimately stop billing; trialing bills nothing yet.
        if sub.status != "active" && sub.status != "past_due" {
            continue;
        }
        let Some(period_end) = sub.current_period_end else {
            continue;
        };
        if period_end > cutoff {
            continue; // a renewal that just came due hasn't had a fair chance
        }
        let charged = events.iter().any(|e| {
            e.subscription_id.as_deref() == Some(sub.external_id.as_str())
                && e.event_type == Kind::Payment
                && is_settled(e)
                && sub
                    .current_period_start
                    .is_none_or(|start| e.occurred_at >= start)
        });
        if !charged {
            out.incidents
                .push(subscription_missed(ws, sub, &period_end));
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::entities::LedgerEntryType;

    const WS: &str = "00000000-0000-0000-0000-000000000001";

    fn t(s: &str) -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339(s).expect("a test timestamp")
    }

    fn id(name: &str) -> Uuid {
        Uuid::new_v5(&Uuid::NAMESPACE_OID, name.as_bytes())
    }

    fn ev(name: &str, external_id: &str, amount_minor: i64) -> Event {
        Event {
            id: id(name),
            workspace_id: Uuid::nil(),
            source: "stripe".into(),
            event_type: Kind::Payment,
            external_id: external_id.into(),
            parent_external_id: None,
            amount_minor,
            currency: "usd".into(),
            status: Status::Succeeded,
            occurred_at: t("2026-07-08T10:00:00Z"),
            reconciled_at: None,
            raw_event_id: None,
            created_at: t("2026-07-08T10:00:00Z"),
            updated_at: t("2026-07-08T10:00:00Z"),
            fee_minor: None,
            trace_id: None,
            payout_id: None,
            environment: "test".into(),
            subscription_id: None,
        }
    }

    fn lg(name: &str, external_ref: &str, amount_minor: i64) -> Ledger {
        Ledger {
            id: id(name),
            workspace_id: Uuid::nil(),
            external_ref: external_ref.into(),
            entry_type: LedgerEntryType::Payment,
            amount_minor,
            currency: "usd".into(),
            // Coverage extends past the events (07-08), so the watermark guard
            // doesn't suppress genuine "missing" incidents for that day.
            occurred_at: t("2026-07-10T12:00:00Z"),
            import_batch_id: None,
            source_filename: Some("ledger.csv".into()),
            source_row_num: Some(1),
            created_at: t("2026-07-08T00:00:00Z"),
            updated_at: t("2026-07-08T00:00:00Z"),
            trace_id: None,
            environment: "test".into(),
        }
    }

    fn sub(external_id: &str) -> Subscription {
        Subscription {
            id: id(external_id),
            workspace_id: Uuid::nil(),
            environment: "test".into(),
            source: "stripe".into(),
            external_id: external_id.into(),
            status: "active".into(),
            interval: Some("month".into()),
            amount_minor: 2000,
            currency: "usd".into(),
            current_period_start: Some(t("2026-06-10T00:00:00Z")),
            // Ended, past the 26h grace.
            current_period_end: Some(t("2026-07-10T00:00:00Z")),
            trace_id: None,
            occurred_at: t("2026-06-10T00:00:00Z"),
            raw_event_id: None,
            created_at: t("2026-06-10T00:00:00Z"),
            updated_at: t("2026-06-10T00:00:00Z"),
        }
    }

    fn run_with(
        events: &[Event],
        ledgers: &[Ledger],
        policy: AmountPolicy,
        subs: &[Subscription],
    ) -> EngineResult {
        reconcile(
            events,
            ledgers,
            &EngineOptions {
                workspace_id: WS,
                now: t("2026-07-12T09:00:00Z"),
                grace_period: TimeDelta::hours(26),
                amount_policy: policy,
                subscriptions: subs,
            },
        )
    }

    fn run(events: &[Event], ledgers: &[Ledger]) -> EngineResult {
        run_with(events, ledgers, AmountPolicy::default(), &[])
    }

    fn kinds(r: &EngineResult) -> Vec<IncidentType> {
        r.incidents.iter().map(|i| i.kind).collect()
    }

    #[test]
    fn fires_the_right_incidents_and_suppresses_timing_false_positives() {
        let mut ccy = ev("e4", "ch_ccy", 5000);
        ccy.currency = "eur".into();
        let mut fresh = ev("e6", "ch_new", 4000);
        fresh.occurred_at = t("2026-07-12T08:30:00Z");
        let events = [
            ev("e1", "ch_1", 2000),     // clean
            ev("e2", "ch_dup", 5000),   // clean (dup flagged via ledger)
            ev("e3", "ch_amt", 10_000), // amount mismatch
            ccy,                        // currency mismatch
            ev("e5", "ch_old", 3000),   // genuine missing (old)
            fresh,                      // suppressed
        ];
        let ledgers = [
            lg("l1", "ch_1", 2000),
            lg("l2a", "ch_dup", 5000),
            lg("l2b", "ch_dup", 5000),
            lg("l3", "ch_amt", 9000),
            lg("l4", "ch_ccy", 5000),
        ];
        let r = run(&events, &ledgers);
        let by = |k: IncidentType| r.incidents.iter().find(|i| i.kind == k).expect("fired");
        assert_eq!(r.incidents.len(), 4, "{:?}", kinds(&r));
        assert_eq!(by(IncidentType::DuplicateLedger).evidence["count"], 2);
        assert_eq!(
            by(IncidentType::AmountMismatch).evidence["delta_minor"],
            1000
        );
        assert_eq!(
            by(IncidentType::CurrencyMismatch).severity,
            IncidentSeverity::Critical
        );
        assert_eq!(
            by(IncidentType::PaymentMissingLedger).subject_external_id,
            "ch_old"
        );
        assert_eq!(r.clean_event_ids, [id("e1"), id("e2")]);
        assert!(!r.incident_event_ids.contains(&id("e6")));
        assert!(!r.clean_event_ids.contains(&id("e6")));
    }

    #[test]
    fn suppresses_missing_payment_when_no_ledger_has_been_imported() {
        assert!(run(&[ev("e1", "ch_1", 1000)], &[]).incidents.is_empty());
    }

    #[test]
    fn does_not_flag_pending_or_failed_payments_as_missing() {
        let mut a = ev("e1", "ch_pending", 1000);
        a.status = Status::Pending;
        let mut b = ev("e2", "ch_failed", 1000);
        b.status = Status::Failed;
        assert!(
            run(&[a, b], &[lg("l1", "ch_other", 1000)])
                .incidents
                .is_empty()
        );
    }

    #[test]
    fn produces_stable_dedupe_keys_across_runs() {
        let events = [ev("e1", "ch_amt", 10_000)];
        let ledgers = [lg("l3", "ch_amt", 9000)];
        let (a, b) = (run(&events, &ledgers), run(&events, &ledgers));
        assert_eq!(a.incidents[0].dedupe_key, b.incidents[0].dedupe_key);
        assert_eq!(
            a.incidents[0].dedupe_key,
            format!("amt:{WS}:payment:ch_amt")
        );
    }

    fn dispute(status: Status) -> Event {
        let mut e = ev("e1", "dp_1", 4999);
        e.event_type = Kind::Dispute;
        e.status = status;
        e
    }

    fn booked(amount_minor: i64) -> Ledger {
        let mut l = lg("l1", "dp_1", amount_minor);
        l.entry_type = LedgerEntryType::Dispute;
        l
    }

    #[test]
    fn a_lost_dispute_with_no_ledger_entry_is_an_incident() {
        let r = run(&[dispute(Status::Lost)], &[lg("l1", "ch_other", 1000)]);
        assert_eq!(kinds(&r), [IncidentType::MissingDispute]);
        assert_eq!(r.incidents[0].severity, IncidentSeverity::High);
    }

    #[test]
    fn a_won_or_open_dispute_is_not_missing() {
        for status in [Status::Won, Status::NeedsResponse] {
            let r = run(&[dispute(status)], &[lg("l1", "ch_other", 1000)]);
            assert!(r.incidents.is_empty(), "{status:?}");
        }
    }

    #[test]
    fn a_lost_dispute_booked_in_the_ledger_reconciles_clean() {
        let r = run(&[dispute(Status::Lost)], &[booked(4999)]);
        assert!(r.incidents.is_empty());
        assert_eq!(r.clean_event_ids, [id("e1")]);
    }

    #[test]
    fn a_booked_dispute_with_the_wrong_amount_still_surfaces_as_a_mismatch() {
        let r = run(&[dispute(Status::Lost)], &[booked(4000)]);
        assert_eq!(kinds(&r), [IncidentType::AmountMismatch]);
    }

    #[test]
    fn an_active_subscription_whose_period_ended_with_no_charge_is_uncollected_revenue() {
        let r = run_with(&[], &[], AmountPolicy::default(), &[sub("sub_1")]);
        assert_eq!(kinds(&r), [IncidentType::MissingSubscriptionCharge]);
        assert_eq!(r.incidents[0].evidence["expected_minor"], 2000);
        assert_eq!(
            r.incidents[0].dedupe_key,
            format!("sub:{WS}:sub_1:2026-07-10T00:00:00+00:00")
        );
    }

    #[test]
    fn the_periods_charge_excuses_it_but_a_previous_periods_does_not() {
        let mut charge = ev("e1", "ch_1", 1000);
        charge.subscription_id = Some("sub_1".into());
        charge.occurred_at = t("2026-07-09T00:00:00Z");
        let r = run_with(
            &[charge.clone()],
            &[],
            AmountPolicy::default(),
            &[sub("sub_1")],
        );
        assert!(r.incidents.is_empty());
        charge.occurred_at = t("2026-05-01T00:00:00Z");
        let r = run_with(&[charge], &[], AmountPolicy::default(), &[sub("sub_1")]);
        assert_eq!(kinds(&r), [IncidentType::MissingSubscriptionCharge]);
    }

    #[test]
    fn canceled_paused_and_trialing_subscriptions_are_owed_nothing() {
        for status in ["canceled", "paused", "trialing"] {
            let mut s = sub("sub_1");
            s.status = status.into();
            let r = run_with(&[], &[], AmountPolicy::default(), &[s]);
            assert!(r.incidents.is_empty(), "{status}");
        }
    }

    #[test]
    fn a_period_that_only_just_ended_is_inside_the_grace_window() {
        let mut s = sub("sub_1");
        s.current_period_end = Some(t("2026-07-12T08:00:00Z"));
        assert!(
            run_with(&[], &[], AmountPolicy::default(), &[s])
                .incidents
                .is_empty()
        );
    }

    #[test]
    fn each_missed_cycle_gets_its_own_dedupe_key() {
        let mut earlier = sub("sub_1");
        earlier.current_period_end = Some(t("2026-06-10T00:00:00Z"));
        let a = run_with(&[], &[], AmountPolicy::default(), &[earlier]);
        let b = run_with(&[], &[], AmountPolicy::default(), &[sub("sub_1")]);
        assert_ne!(a.incidents[0].dedupe_key, b.incidents[0].dedupe_key);
    }

    #[test]
    fn exact_policy_flags_a_one_unit_difference() {
        let r = run(&[ev("e1", "ch_1", 10_000)], &[lg("l1", "ch_1", 9999)]);
        assert_eq!(kinds(&r), [IncidentType::AmountMismatch]);
        assert!(r.clean_event_ids.is_empty());
    }

    #[test]
    fn tolerance_policy_clears_rounding_within_epsilon_only() {
        let events = [ev("e1", "ch_1", 10_000)];
        let within = AmountPolicy {
            tolerance_min_minor: 2,
            ..AmountPolicy::default()
        };
        let r = run_with(&events, &[lg("l1", "ch_1", 9999)], within, &[]);
        assert!(r.incidents.is_empty());
        assert_eq!(r.clean_event_ids, [id("e1")]);

        let beyond = AmountPolicy {
            tolerance_bps: 5.0,
            tolerance_min_minor: 2,
            fee_net: false,
        };
        let r = run_with(&events, &[lg("l1", "ch_1", 9000)], beyond, &[]);
        assert_eq!(kinds(&r), [IncidentType::AmountMismatch]);
        assert_eq!(r.incidents[0].evidence["delta_minor"], 1000);
    }

    #[test]
    fn fee_net_policy_accepts_a_ledger_booked_net_of_fee_only() {
        let mut charged = ev("e1", "ch_1", 10_000);
        charged.fee_minor = Some(320);
        let net = AmountPolicy {
            fee_net: true,
            ..AmountPolicy::default()
        };
        let r = run_with(&[charged.clone()], &[lg("l1", "ch_1", 9680)], net, &[]);
        assert!(r.incidents.is_empty());
        assert_eq!(r.clean_event_ids, [id("e1")]);
        let r = run_with(&[charged], &[lg("l1", "ch_1", 9000)], net, &[]);
        assert_eq!(kinds(&r), [IncidentType::AmountMismatch]);
    }

    // ------------------------------------------------ amount policy, as a table

    fn policy(tolerance_bps: f64, tolerance_min_minor: i64, fee_net: bool) -> AmountPolicy {
        AmountPolicy {
            tolerance_bps,
            tolerance_min_minor,
            fee_net,
        }
    }

    fn reconcile_amounts(
        event: i64,
        fee: Option<i64>,
        ledger: i64,
        p: AmountPolicy,
    ) -> (MatchReason, i64) {
        let mut e = ev("e", "ch", event);
        e.fee_minor = fee;
        amounts_reconcile(&e, &lg("l", "ch", ledger), &p)
    }

    #[test]
    fn the_amount_policy_table() {
        use MatchReason::{Exact, FeeNet, Mismatch, Tolerance};
        let exact = AmountPolicy::default();
        for (event, fee, ledger, p, expected) in [
            // Exact equality needs no policy and reports no residual.
            (10_000, None, 10_000, exact, (Exact, 0)),
            (10_000, Some(300), 10_000, policy(0.0, 0, true), (Exact, 0)),
            (-500, None, -500, exact, (Exact, 0)),
            // The default is exact: one unit either way is a mismatch.
            (10_000, None, 9_999, exact, (Mismatch, 1)),
            (9_999, None, 10_000, exact, (Mismatch, -1)),
            // Fee-net: gross − fee == ledger, and only exactly.
            (10_000, Some(320), 9_680, policy(0.0, 0, true), (FeeNet, 0)),
            (
                10_000,
                Some(320),
                9_681,
                policy(0.0, 0, true),
                (Mismatch, 319),
            ),
            (10_000, Some(320), 9_680, exact, (Mismatch, 320)),
            (10_000, None, 9_680, policy(0.0, 0, true), (Mismatch, 320)),
            // bps of the larger side: 10 bps of 10 000 is 10.
            (10_000, None, 9_990, policy(10.0, 0, false), (Tolerance, 10)),
            (
                9_990,
                None,
                10_000,
                policy(10.0, 0, false),
                (Tolerance, -10),
            ),
            (10_000, None, 9_989, policy(10.0, 0, false), (Mismatch, 11)),
            // Rounded as the TS engine rounded: 5 bps of 9 999 is 4.9995 → 5.
            (9_999, None, 9_994, policy(5.0, 0, false), (Tolerance, 5)),
            // The floor and the bps, whichever is larger.
            (100, None, 97, policy(10.0, 3, false), (Tolerance, 3)),
            (100, None, 96, policy(10.0, 3, false), (Mismatch, 4)),
            (
                1_000_000,
                None,
                999_000,
                policy(10.0, 3, false),
                (Tolerance, 1_000),
            ),
            // Negative amounts are sized by magnitude.
            (
                -10_000,
                None,
                -9_990,
                policy(10.0, 0, false),
                (Tolerance, -10),
            ),
            // Fee-net is tried before tolerance, and wins when both would.
            (10_000, Some(5), 9_995, policy(10.0, 0, true), (FeeNet, 0)),
        ] {
            assert_eq!(
                reconcile_amounts(event, fee, ledger, p),
                expected,
                "event {event} fee {fee:?} ledger {ledger} {p:?}"
            );
        }
    }

    #[test]
    fn with_no_relaxation_only_equal_amounts_ever_match() {
        for event in (-3..=3).map(|i| i * 777) {
            for ledger in (-3..=3).map(|i| i * 777) {
                let (reason, delta) =
                    reconcile_amounts(event, Some(1), ledger, AmountPolicy::default());
                assert_eq!(
                    reason == MatchReason::Exact,
                    event == ledger,
                    "{event} vs {ledger}"
                );
                assert_eq!(
                    delta,
                    event - ledger,
                    "the residual is signed stripe − ledger"
                );
            }
        }
    }

    #[test]
    fn a_tolerance_is_symmetric_in_which_side_is_larger() {
        let p = policy(25.0, 2, false);
        for (a, b) in [(10_000, 9_975), (10_000, 9_974), (50, 48), (50, 47), (1, 0)] {
            let (forward, d1) = reconcile_amounts(a, None, b, p);
            let (backward, d2) = reconcile_amounts(b, None, a, p);
            assert_eq!(forward, backward, "{a} vs {b}");
            assert_eq!(d1, -d2);
        }
    }

    /// A ledger booked net of fees and off by a cent of rounding is not
    /// matched: fee-net is exact, and the tolerance is measured against the
    /// gross, so the two relaxations do not compose.
    #[test]
    fn fee_net_and_tolerance_do_not_compose() {
        let (reason, delta) = reconcile_amounts(10_000, Some(320), 9_679, policy(0.0, 1, true));
        assert_eq!((reason, delta), (MatchReason::Mismatch, 321));
    }

    // ------------------------------------------------------- the timing guards

    fn at(external_id: &str, occurred: &str) -> Event {
        let mut e = ev(external_id, external_id, 1000);
        e.occurred_at = t(occurred);
        e
    }

    #[test]
    fn the_grace_period_is_measured_from_now_and_its_edge_is_flagged() {
        // now 2026-07-12T09:00Z, grace 26h ⇒ cutoff 2026-07-11T07:00Z; the
        // ledger covers past it, so the watermark holds nothing back.
        let mut covering = lg("l", "ch_other", 1);
        covering.occurred_at = t("2026-07-12T08:00:00Z");
        let ledger = [covering];
        let on_edge = run(&[at("ch_edge", "2026-07-11T07:00:00Z")], &ledger);
        assert_eq!(kinds(&on_edge), [IncidentType::PaymentMissingLedger]);
        let inside = run(&[at("ch_in", "2026-07-11T07:00:01Z")], &ledger);
        assert!(inside.incidents.is_empty());
        assert!(
            inside.incident_event_ids.is_empty() && inside.clean_event_ids.is_empty(),
            "a suppressed event is neither clean nor an incident: it waits"
        );
    }

    #[test]
    fn the_ledger_watermark_holds_back_events_newer_than_the_ledger_covers() {
        let mut old_ledger = lg("l", "ch_other", 1);
        old_ledger.occurred_at = t("2026-07-05T00:00:00Z");
        let newer = run(
            &[at("ch_new", "2026-07-06T00:00:00Z")],
            &[old_ledger.clone()],
        );
        assert!(
            newer.incidents.is_empty(),
            "the ledger has not reached that day yet"
        );
        let covered = run(
            &[at("ch_old", "2026-07-05T00:00:00Z")],
            &[old_ledger.clone()],
        );
        assert_eq!(kinds(&covered), [IncidentType::PaymentMissingLedger]);
        // Any ledger row moves the watermark, whatever its type.
        let mut refund_row = lg("l2", "re_x", 1);
        refund_row.entry_type = LedgerEntryType::Refund;
        refund_row.occurred_at = t("2026-07-07T00:00:00Z");
        let moved = run(
            &[at("ch_new", "2026-07-06T00:00:00Z")],
            &[old_ledger, refund_row],
        );
        assert_eq!(kinds(&moved), [IncidentType::PaymentMissingLedger]);
    }

    #[test]
    fn a_matched_event_is_judged_whatever_its_age() {
        let mut fresh = ev("e1", "ch_1", 1000);
        fresh.occurred_at = t("2026-07-12T08:59:00Z");
        let r = run(&[fresh], &[lg("l1", "ch_1", 900)]);
        assert_eq!(
            kinds(&r),
            [IncidentType::AmountMismatch],
            "the guards hold back only the missing rules"
        );
    }

    // ------------------------------------------------- matching and the rules

    #[test]
    fn references_match_trimmed_and_case_insensitively_and_currencies_too() {
        let mut e = ev("e1", "CH_Mixed", 1000);
        e.currency = "USD".into();
        let mut l = lg("l1", "  ch_mixed ", 1000);
        l.currency = " usd".into();
        let r = run(&[e], &[l]);
        assert!(r.incidents.is_empty(), "{:?}", kinds(&r));
        assert_eq!(r.clean_event_ids, [id("e1")]);
    }

    #[test]
    fn a_ledger_row_of_another_type_does_not_satisfy_a_payment() {
        let mut refund_row = lg("l1", "ch_1", 1000);
        refund_row.entry_type = LedgerEntryType::Refund;
        let r = run(&[ev("e1", "ch_1", 1000)], &[refund_row]);
        assert_eq!(kinds(&r), [IncidentType::PaymentMissingLedger]);
    }

    #[test]
    fn a_settled_refund_with_no_ledger_refund_is_missing_and_names_its_charge() {
        let mut refund = ev("e1", "re_1", 700);
        refund.event_type = Kind::Refund;
        refund.parent_external_id = Some("ch_1".into());
        let r = run(&[refund.clone()], &[lg("l1", "ch_1", 1000)]);
        assert_eq!(kinds(&r), [IncidentType::MissingRefund]);
        let i = &r.incidents[0];
        assert_eq!(i.dedupe_key, format!("mr:{WS}:refund:re_1"));
        assert_eq!(i.evidence["stripe"]["refunded_charge"], "ch_1");
        assert_eq!(i.severity, IncidentSeverity::High);
        for status in [Status::Pending, Status::Failed, Status::Canceled] {
            refund.status = status;
            assert!(
                run(&[refund.clone()], &[lg("l1", "ch_1", 1000)])
                    .incidents
                    .is_empty(),
                "{status:?} moved no money"
            );
        }
    }

    #[test]
    fn a_refunded_charge_is_still_settled_money_that_must_be_booked() {
        for status in [Status::Refunded, Status::PartiallyRefunded] {
            let mut e = ev("e1", "ch_1", 1000);
            e.status = status;
            assert_eq!(
                kinds(&run(&[e], &[lg("l1", "ch_other", 1)])),
                [IncidentType::PaymentMissingLedger],
                "{status:?}"
            );
        }
    }

    #[test]
    fn the_settled_table() {
        for (kind, status, settled) in [
            (Kind::Payment, Status::Succeeded, true),
            (Kind::Payment, Status::Refunded, true),
            (Kind::Payment, Status::PartiallyRefunded, true),
            (Kind::Payment, Status::Pending, false),
            (Kind::Payment, Status::Failed, false),
            (Kind::Payment, Status::Canceled, false),
            (Kind::Refund, Status::Succeeded, true),
            (Kind::Refund, Status::Pending, false),
            (Kind::Dispute, Status::Lost, true),
            (Kind::Dispute, Status::Won, false),
            (Kind::Dispute, Status::UnderReview, false),
            (Kind::Dispute, Status::NeedsResponse, false),
        ] {
            let mut e = ev("e", "x", 1);
            e.event_type = kind;
            e.status = status;
            assert_eq!(is_settled(&e), settled, "{kind:?} {status:?}");
        }
    }

    #[test]
    fn a_currency_mismatch_outranks_the_amount_and_says_both_currencies() {
        let mut e = ev("e1", "ch_1", 1000);
        e.currency = "eur".into();
        let r = run(&[e], &[lg("l1", "ch_1", 5)]);
        assert_eq!(kinds(&r), [IncidentType::CurrencyMismatch]);
        assert_eq!(
            r.incidents[0].evidence["message"],
            "Currency differs for ch_1: Stripe EUR vs ledger USD."
        );
        assert_eq!(r.incident_event_ids, [id("e1")]);
        assert_eq!(r.incidents[0].ledger_entry_id, Some(id("l1")));
    }

    #[test]
    fn evidence_carries_both_sides_the_delta_and_the_policy() {
        let p = policy(5.0, 2, true);
        let r = run_with(
            &[ev("e1", "ch_1", 10_000)],
            &[lg("l1", "ch_1", 9_000)],
            p,
            &[],
        );
        let e = &r.incidents[0].evidence;
        assert_eq!(e["rule"], "amount_mismatch");
        assert_eq!(e["delta_minor"], 1000);
        assert_eq!(e["stripe"]["amount_minor"], 10_000);
        assert_eq!(e["stripe"]["occurred_at"], "2026-07-08T10:00:00+00:00");
        assert_eq!(e["ledger"]["amount_minor"], 9_000);
        assert_eq!(e["ledger"]["source_row_num"], 1);
        assert_eq!(
            e["match_policy"],
            serde_json::json!({"toleranceBps": 5.0, "toleranceMinMinor": 2, "feeNet": true})
        );
        assert_eq!(
            e["message"],
            "Amount differs for ch_1: Stripe 100.00 USD vs ledger 90.00 USD."
        );
    }

    #[test]
    fn a_missing_payment_says_its_amount_in_its_currency() {
        let mut e = ev("e1", "ch_1", 1500);
        e.currency = "jpy".into();
        let r = run(&[e], &[lg("l1", "ch_other", 1)]);
        assert_eq!(
            r.incidents[0].evidence["message"],
            "Stripe payment ch_1 (1500 JPY) has no ledger entry."
        );
        assert_eq!(r.incidents[0].evidence["ledger"], serde_json::Value::Null);
    }

    #[test]
    fn duplicates_are_per_type_and_normalized_reference_and_list_every_row() {
        let mut refund_row = lg("l3", "ch_d", 50);
        refund_row.entry_type = LedgerEntryType::Refund;
        let r = run(
            &[],
            &[
                lg("l1", "CH_D", 50),
                lg("l2", "ch_d ", 50),
                refund_row,
                lg("l4", "ch_e", 1),
            ],
        );
        assert_eq!(kinds(&r), [IncidentType::DuplicateLedger]);
        let i = &r.incidents[0];
        assert_eq!(i.dedupe_key, format!("dup:{WS}:payment:ch_d"));
        assert_eq!(i.evidence["count"], 2);
        assert_eq!(i.subject_external_id, "CH_D", "the first row as written");
        assert_eq!(i.ledger_entry_id, Some(id("l1")));
        assert_eq!(
            i.evidence["ledger_entry_ids"],
            serde_json::json!([id("l1"), id("l2")])
        );
        assert_eq!(i.financial_event_id, None);
    }

    #[test]
    fn a_duplicated_ledger_row_still_reconciles_its_event_against_the_first_row() {
        let r = run(
            &[ev("e1", "ch_1", 1000)],
            &[lg("l1", "ch_1", 1000), lg("l2", "ch_1", 999)],
        );
        assert_eq!(kinds(&r), [IncidentType::DuplicateLedger]);
        assert_eq!(r.clean_event_ids, [id("e1")]);
    }

    #[test]
    fn every_settled_event_with_a_ledger_row_is_exactly_one_of_clean_or_incident() {
        let mut events = Vec::new();
        let mut ledgers = Vec::new();
        for i in 0..40_i64 {
            let name = format!("ch_{i}");
            let mut e = ev(&format!("e{i}"), &name, 1000 + i);
            if i % 7 == 0 {
                e.currency = "eur".into();
            }
            events.push(e);
            ledgers.push(lg(&format!("l{i}"), &name, 1000 + i - (i % 3)));
        }
        let r = run_with(&events, &ledgers, policy(0.0, 1, false), &[]);
        for e in &events {
            let clean = r.clean_event_ids.contains(&e.id);
            let flagged = r.incident_event_ids.contains(&e.id);
            assert!(
                clean ^ flagged,
                "{} is clean={clean} flagged={flagged}",
                e.external_id
            );
        }
        // Off by 2 with a floor of 1 is the only amount mismatch.
        let amount = r
            .incidents
            .iter()
            .filter(|i| i.kind == IncidentType::AmountMismatch)
            .count();
        let expected = (0..40_i64).filter(|i| i % 7 != 0 && i % 3 == 2).count();
        assert_eq!(amount, expected);
    }

    #[test]
    fn dedupe_keys_ignore_input_order_amounts_and_run_time() {
        let events = [
            ev("e1", "ch_amt", 10_000),
            ev("e2", "ch_missing", 5),
            ev("e3", "ch_ok", 7),
        ];
        let ledgers = [
            lg("l1", "ch_amt", 9_000),
            lg("l2", "ch_ok", 7),
            lg("l3", "ch_ok", 7),
        ];
        let keys = |r: &EngineResult| {
            let mut k: Vec<String> = r.incidents.iter().map(|i| i.dedupe_key.clone()).collect();
            k.sort();
            k
        };
        let forward = run(&events, &ledgers);
        let mut rev_events = events.clone();
        rev_events.reverse();
        let mut rev_ledgers = ledgers.clone();
        rev_ledgers.reverse();
        assert_eq!(keys(&forward), keys(&run(&rev_events, &rev_ledgers)));

        let mut drifted = events.clone();
        drifted[0].amount_minor = 12_345;
        let later = reconcile(
            &drifted,
            &ledgers,
            &EngineOptions {
                workspace_id: WS,
                now: t("2026-07-20T09:00:00Z"),
                grace_period: TimeDelta::hours(26),
                amount_policy: AmountPolicy::default(),
                subscriptions: &[],
            },
        );
        assert_eq!(
            keys(&forward),
            keys(&later),
            "one problem, one key, every run"
        );
        assert_eq!(
            keys(&forward),
            [
                format!("amt:{WS}:payment:ch_amt"),
                format!("dup:{WS}:payment:ch_ok"),
                format!("ml:{WS}:payment:ch_missing"),
            ]
        );
    }

    #[test]
    fn two_workspaces_never_share_a_dedupe_key() {
        let events = [ev("e1", "ch_1", 1)];
        let ledgers = [lg("l1", "ch_other", 1)];
        let other = reconcile(
            &events,
            &ledgers,
            &EngineOptions {
                workspace_id: "00000000-0000-0000-0000-000000000002",
                now: t("2026-07-12T09:00:00Z"),
                grace_period: TimeDelta::hours(26),
                amount_policy: AmountPolicy::default(),
                subscriptions: &[],
            },
        );
        assert_ne!(
            run(&events, &ledgers).incidents[0].dedupe_key,
            other.incidents[0].dedupe_key
        );
    }

    // ------------------------------------------------------- subscriptions

    #[test]
    fn a_past_due_subscription_is_still_owed_its_charge() {
        let mut s = sub("sub_1");
        s.status = "past_due".into();
        let r = run_with(&[], &[], AmountPolicy::default(), &[s]);
        assert_eq!(kinds(&r), [IncidentType::MissingSubscriptionCharge]);
        assert!(
            r.incidents[0].evidence["message"]
                .as_str()
                .is_some_and(|m| m.contains("(20.00 USD/month) is past_due")),
            "{}",
            r.incidents[0].evidence["message"]
        );
    }

    #[test]
    fn only_a_settled_payment_of_that_subscription_excuses_the_period() {
        let excused = |charge: Event| {
            run_with(&[charge], &[], AmountPolicy::default(), &[sub("sub_1")])
                .incidents
                .is_empty()
        };
        let mut charge = ev("e1", "ch_1", 2000);
        charge.subscription_id = Some("sub_1".into());
        charge.occurred_at = t("2026-06-20T00:00:00Z");
        assert!(excused(charge.clone()));

        let mut pending = charge.clone();
        pending.status = Status::Pending;
        assert!(!excused(pending), "a pending charge collected nothing");
        let mut other_sub = charge.clone();
        other_sub.subscription_id = Some("sub_2".into());
        assert!(!excused(other_sub));
        let mut refund = charge.clone();
        refund.event_type = Kind::Refund;
        assert!(!excused(refund), "a refund is not a charge");
        let mut on_start = charge;
        on_start.occurred_at = t("2026-06-10T00:00:00Z");
        assert!(excused(on_start), "the period's first instant counts");
    }

    #[test]
    fn a_subscription_without_a_period_end_or_start_is_judged_by_what_it_has() {
        let mut no_end = sub("sub_1");
        no_end.current_period_end = None;
        assert!(
            run_with(&[], &[], AmountPolicy::default(), &[no_end])
                .incidents
                .is_empty()
        );

        let mut no_start = sub("sub_1");
        no_start.current_period_start = None;
        let mut ancient = ev("e1", "ch_1", 2000);
        ancient.subscription_id = Some("sub_1".into());
        ancient.occurred_at = t("2020-01-01T00:00:00Z");
        assert!(
            run_with(&[ancient], &[], AmountPolicy::default(), &[no_start])
                .incidents
                .is_empty(),
            "with no start, any settled charge counts"
        );
    }

    #[test]
    fn the_iso_form_is_postgres_text() {
        assert_eq!(iso(&t("2026-07-12T14:00:00Z")), "2026-07-12T14:00:00+00:00");
        assert_eq!(
            iso(&t("2026-07-12T14:00:00.5+02:00")),
            "2026-07-12T14:00:00.500+02:00"
        );
    }
}
