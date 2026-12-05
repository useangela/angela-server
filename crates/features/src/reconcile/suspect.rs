//! Deploy-anchored suspect detection: for each deploy marker, compare each
//! incident type's rate (incidents per event) in the window after it against
//! the equal-length window before it. A material jump past the guards is a
//! suspect finding. Pure; the database wiring lives in the reconcile service.

use std::collections::BTreeMap;

use chrono::{DateTime, FixedOffset, TimeDelta};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct Deploy {
    pub id: Uuid,
    pub deployed_at: DateTime<FixedOffset>,
}

#[derive(Debug, Clone)]
pub struct SuspectIncident {
    pub incident_type: String,
    pub occurred_at: DateTime<FixedOffset>,
    pub amount_minor: Option<i64>,
    pub currency: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Impact {
    pub currency: String,
    /// A decimal string, as the TS service stored it (`bigint.toString()`).
    pub minor: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SuspectFinding {
    pub deploy_id: Uuid,
    pub incident_type: String,
    pub before_rate: f64,
    pub after_rate: f64,
    pub incident_count: usize,
    pub impact: Vec<Impact>,
}

#[derive(Debug, Clone, Copy)]
pub struct Thresholds {
    pub factor: f64,
    pub floor: f64,
    pub min_after_count: usize,
    pub min_events: usize,
    pub lookback_days: i64,
    pub max_window_days: i64,
}

pub const DEFAULTS: Thresholds = Thresholds {
    factor: 3.0,
    floor: 0.01,
    min_after_count: 5,
    min_events: 20,
    lookback_days: 7,
    max_window_days: 14,
};

#[allow(
    clippy::cast_precision_loss,
    reason = "counts of a bounded window; a rate needs no more precision"
)]
fn rate(n: usize, of: usize) -> f64 {
    n as f64 / of as f64
}

pub fn find_suspects(
    deploys: &[Deploy],
    incidents: &[SuspectIncident],
    events: &[DateTime<FixedOffset>],
    now: DateTime<FixedOffset>,
    t: &Thresholds,
) -> Vec<SuspectFinding> {
    let mut sorted: Vec<&Deploy> = deploys.iter().collect();
    sorted.sort_by_key(|d| d.deployed_at);
    let in_window = |at: &DateTime<FixedOffset>, lo, hi| *at >= lo && *at < hi;
    let count_events = |lo, hi| events.iter().filter(|e| in_window(e, lo, hi)).count();

    // Types in first-seen order, as the TS Set iterated them.
    let mut types: Vec<&str> = Vec::new();
    for i in incidents {
        if !types.contains(&i.incident_type.as_str()) {
            types.push(&i.incident_type);
        }
    }

    let mut findings = Vec::new();
    for (i, d) in sorted.iter().enumerate() {
        let d_at = d.deployed_at;
        if d_at < now - TimeDelta::days(t.lookback_days) {
            continue; // only recent deploys
        }
        let next_at = sorted.get(i + 1).map_or(now, |n| n.deployed_at);
        let after_end = next_at
            .min(d_at + TimeDelta::days(t.max_window_days))
            .min(now);
        let after_len = after_end - d_at;
        if after_len <= TimeDelta::zero() {
            continue;
        }
        let before_start = d_at - after_len;
        let events_after = count_events(d_at, after_end);
        let events_before = count_events(before_start, d_at);
        if events_after < t.min_events || events_before < t.min_events {
            continue;
        }
        for kind in &types {
            let of_type = incidents.iter().filter(|x| x.incident_type == *kind);
            let after: Vec<&SuspectIncident> = of_type
                .clone()
                .filter(|x| in_window(&x.occurred_at, d_at, after_end))
                .collect();
            let before_count = of_type
                .filter(|x| in_window(&x.occurred_at, before_start, d_at))
                .count();
            let after_rate = rate(after.len(), events_after);
            let before_rate = rate(before_count, events_before);
            let jumped = before_count == 0 || after_rate >= t.factor * before_rate;
            if !(after.len() >= t.min_after_count && after_rate >= t.floor && jumped) {
                continue;
            }
            let mut by_currency: BTreeMap<String, i128> = BTreeMap::new();
            let mut order: Vec<String> = Vec::new();
            for inc in &after {
                let Some(minor) = inc.amount_minor else {
                    continue;
                };
                let cur = inc.currency.clone().unwrap_or_else(|| "unknown".into());
                if !by_currency.contains_key(&cur) {
                    order.push(cur.clone());
                }
                *by_currency.entry(cur).or_default() += i128::from(minor);
            }
            findings.push(SuspectFinding {
                deploy_id: d.id,
                incident_type: (*kind).to_owned(),
                before_rate,
                after_rate,
                incident_count: after.len(),
                impact: order
                    .into_iter()
                    .map(|currency| Impact {
                        minor: by_currency[&currency].to_string(),
                        currency,
                    })
                    .collect(),
            });
        }
    }
    findings
}

/// The e-mail a newly detected suspect sends.
pub fn suspect_mail(environment: &str, f: &SuspectFinding) -> (String, String) {
    let esc = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let dollars = if f.impact.is_empty() {
        "—".to_owned()
    } else {
        f.impact
            .iter()
            .map(|i| {
                let minor: f64 = i.minor.parse().unwrap_or(0.0);
                format!("{} {:.2}", i.currency.to_uppercase(), minor / 100.0)
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let html = format!(
        "<p>🚀 <strong>Suspect deploy</strong> in <strong>{}</strong>.</p><p><code>{}</code> jumped {:.1}% → {:.1}% ({} incidents, {dollars}).</p>",
        esc(environment),
        f.incident_type.replace('_', " "),
        f.before_rate * 100.0,
        f.after_rate * 100.0,
        f.incident_count,
    );
    (
        format!("Suspect deploy — {} ({environment})", f.incident_type),
        html,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339("2026-01-10T00:00:00Z").expect("a timestamp")
    }

    #[allow(clippy::cast_possible_truncation, reason = "test fixture days")]
    fn iso(days: f64) -> DateTime<FixedOffset> {
        base() + TimeDelta::milliseconds((days * 86_400_000.0) as i64)
    }

    fn now() -> DateTime<FixedOffset> {
        iso(3.0)
    }

    fn events() -> Vec<DateTime<FixedOffset>> {
        let mut out = Vec::new();
        for d in -3..3 {
            for i in 0..40 {
                out.push(iso(f64::from(d) + f64::from(i) / 40.0));
            }
        }
        out
    }

    fn deploys() -> Vec<Deploy> {
        vec![Deploy {
            id: Uuid::nil(),
            deployed_at: iso(0.0),
        }]
    }

    fn incidents(before: u32, after: u32) -> Vec<SuspectIncident> {
        let one = |d: f64| SuspectIncident {
            incident_type: "payment_missing_ledger".into(),
            occurred_at: iso(d),
            amount_minor: Some(1000),
            currency: Some("usd".into()),
        };
        (0..before)
            .map(|i| one(-1.0 - f64::from(i) / 100.0))
            .chain((0..after).map(|i| one(1.0 + f64::from(i) / 100.0)))
            .collect()
    }

    #[test]
    fn flags_a_genuine_rate_jump_and_sums_impact_per_currency() {
        let found = find_suspects(&deploys(), &incidents(1, 20), &events(), now(), &DEFAULTS);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].incident_type, "payment_missing_ledger");
        assert_eq!(found[0].incident_count, 20);
        assert!(found[0].after_rate > found[0].before_rate * 3.0);
        assert_eq!(
            found[0].impact,
            [Impact {
                currency: "usd".into(),
                minor: "20000".into()
            }]
        );
    }

    #[test]
    fn does_not_flag_a_stable_rate() {
        assert!(
            find_suspects(&deploys(), &incidents(18, 20), &events(), now(), &DEFAULTS).is_empty()
        );
    }

    #[test]
    fn does_not_flag_below_the_volume_guard() {
        let few = [iso(-1.0), iso(1.0)];
        assert!(find_suspects(&deploys(), &incidents(0, 8), &few, now(), &DEFAULTS).is_empty());
    }

    #[test]
    fn flags_when_the_type_was_absent_before_the_deploy() {
        let found = find_suspects(&deploys(), &incidents(0, 10), &events(), now(), &DEFAULTS);
        assert_eq!(found.len(), 1);
        assert!(found[0].before_rate.abs() < f64::EPSILON);
    }

    #[test]
    fn skips_when_only_the_after_window_meets_min_events() {
        let mut evs: Vec<_> = [-1.5, -1.4, -1.3, -1.2, -1.1]
            .into_iter()
            .map(iso)
            .collect();
        evs.extend((0..22).map(|i| iso(0.1 + f64::from(i) * 0.1)));
        assert!(find_suspects(&deploys(), &incidents(0, 15), &evs, now(), &DEFAULTS).is_empty());
    }

    #[test]
    fn the_mail_names_the_jump_and_its_impact() {
        let found = find_suspects(&deploys(), &incidents(1, 20), &events(), now(), &DEFAULTS);
        let (subject, html) = suspect_mail("production", &found[0]);
        assert_eq!(
            subject,
            "Suspect deploy — payment_missing_ledger (production)"
        );
        assert!(html.contains("payment missing ledger"), "{html}");
        assert!(html.contains("USD 200.00"), "{html}");
    }
}
