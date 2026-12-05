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
}
