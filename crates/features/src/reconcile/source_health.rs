//! Adaptive silent-source detection. Pure assessor: given each source's recent
//! receipt timestamps (`created_at`) plus its previously learned cadence,
//! decide healthy or silent. The reconcile service loads, persists and
//! notifies.

use chrono::{DateTime, FixedOffset, TimeDelta};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Processor,
    Ledger,
}

impl Side {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Processor => "processor",
            Self::Ledger => "ledger",
        }
    }

    pub fn parse(s: &str) -> Self {
        if s == "ledger" {
            Self::Ledger
        } else {
            Self::Processor
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Healthy,
    Silent,
}

impl Status {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Healthy => "healthy",
            Self::Silent => "silent",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SourceInput {
    pub source: String,
    pub side: Side,
    pub timestamps: Vec<DateTime<FixedOffset>>,
    pub prior_gap_seconds: Option<f64>,
    pub prior_last_event_at: Option<DateTime<FixedOffset>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SourceAssessment {
    pub source: String,
    pub side: Side,
    pub last_event_at: Option<DateTime<FixedOffset>>,
    pub typical_gap_seconds: Option<f64>,
    pub event_count: usize,
    pub status: Status,
}

#[derive(Debug, Clone, Copy)]
pub struct Thresholds {
    pub factor: f64,
    pub floor_seconds: f64,
    pub min_events: usize,
    pub lookback_days: i64,
}

pub const DEFAULTS: Thresholds = Thresholds {
    factor: 3.0,
    floor_seconds: 2.0 * 3600.0,
    min_events: 10,
    lookback_days: 30,
};

#[allow(clippy::cast_precision_loss, reason = "milliseconds between receipts")]
fn seconds(d: TimeDelta) -> f64 {
    d.num_milliseconds() as f64 / 1000.0
}

/// 90th percentile of consecutive inter-event gaps in seconds, nearest-rank.
fn p90_gap(sorted: &[DateTime<FixedOffset>]) -> Option<f64> {
    if sorted.len() < 2 {
        return None;
    }
    let mut gaps: Vec<f64> = sorted.windows(2).map(|w| seconds(w[1] - w[0])).collect();
    gaps.sort_by(f64::total_cmp);
    // 1-based nearest rank: ceil(0.9 · n), computed exactly in integers.
    let rank = (gaps.len() * 9).div_ceil(10).clamp(1, gaps.len());
    gaps.get(rank - 1).copied()
}

pub fn assess_sources(
    sources: &[SourceInput],
    now: DateTime<FixedOffset>,
    t: &Thresholds,
) -> Vec<SourceAssessment> {
    sources
        .iter()
        .map(|s| {
            let mut times = s.timestamps.clone();
            times.sort();
            let event_count = times.len();
            // Most recent receipt: this window's, else the stored last-seen, so a
            // source with an empty window is still judged against its history.
            let last = times.last().copied().or(s.prior_last_event_at);
            // Learn a fresh cadence with enough history, else keep the learned
            // one. Grace (no gap) only when neither exists.
            let gap = if event_count >= t.min_events {
                p90_gap(&times)
            } else {
                s.prior_gap_seconds
            };
            let silent = match (gap, last) {
                (Some(gap), Some(last)) => {
                    seconds(now - last) > (t.factor * gap).max(t.floor_seconds)
                }
                _ => false,
            };
            SourceAssessment {
                source: s.source.clone(),
                side: s.side,
                last_event_at: last,
                typical_gap_seconds: gap,
                event_count,
                status: if silent {
                    Status::Silent
                } else {
                    Status::Healthy
                },
            }
        })
        .collect()
}

/// A cadence for display: "~every 15m" / "~every 2h" / "~every 3d".
pub fn humanize_gap(seconds: Option<f64>) -> String {
    let Some(s) = seconds.filter(|s| s.is_finite()) else {
        return "learning…".into();
    };
    if s < 90.0 * 60.0 {
        format!("~every {}m", (s / 60.0).round().max(1.0))
    } else if s < 36.0 * 3600.0 {
        format!("~every {}h", (s / 3600.0).round())
    } else {
        format!("~every {}d", (s / 86_400.0).round())
    }
}

/// The e-mail a healthy↔silent transition sends: `(subject, html)`.
pub fn transition_mail(
    environment: &str,
    a: &SourceAssessment,
    now: DateTime<FixedOffset>,
) -> (String, String) {
    if a.status == Status::Healthy {
        return (
            format!("✅ {} resumed ({environment})", a.source),
            format!(
                "<p>✅ <strong>{}</strong> ({environment}) is receiving events again.</p>",
                a.source
            ),
        );
    }
    let ago = a.last_event_at.map_or_else(
        || "unknown".to_owned(),
        |last| {
            let min = (seconds(now - last) / 60.0).round();
            if min < 90.0 {
                format!("{min}m")
            } else {
                format!("{}h", (min / 60.0).round())
            }
        },
    );
    (
        format!("🔕 Source silent: {} ({environment})", a.source),
        format!(
            "<p>🔕 <strong>{}</strong> ({environment}) has gone silent — last event {ago} ago, normally {}.</p>",
            a.source,
            humanize_gap(a.typical_gap_seconds)
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z").expect("a timestamp")
    }

    fn ago_min(m: i64) -> DateTime<FixedOffset> {
        now() - TimeDelta::minutes(m)
    }

    /// `count` events `gap` minutes apart, the most recent `last_ago` minutes ago.
    fn steady(gap: i64, count: i64, last_ago: i64) -> Vec<DateTime<FixedOffset>> {
        (0..count).map(|i| ago_min(last_ago + i * gap)).collect()
    }

    fn one(timestamps: Vec<DateTime<FixedOffset>>) -> SourceInput {
        SourceInput {
            source: "stripe".into(),
            side: Side::Processor,
            timestamps,
            prior_gap_seconds: None,
            prior_last_event_at: None,
        }
    }

    fn status(input: SourceInput) -> Status {
        assess_sources(&[input], now(), &DEFAULTS)[0].status
    }

    #[test]
    fn stays_healthy_within_the_learned_cadence() {
        let a = &assess_sources(&[one(steady(15, 20, 10))], now(), &DEFAULTS)[0];
        assert_eq!(a.status, Status::Healthy);
        assert!(a.typical_gap_seconds.is_some_and(|g| g > 0.0));
        assert_eq!(a.event_count, 20);
    }

    #[test]
    fn flags_silent_when_the_gap_exceeds_factor_times_cadence_and_the_floor() {
        assert_eq!(status(one(steady(15, 20, 200))), Status::Silent);
    }

    #[test]
    fn graces_a_brand_new_source_with_no_baseline() {
        let a = &assess_sources(&[one(steady(15, 5, 5000))], now(), &DEFAULTS)[0];
        assert_eq!(a.status, Status::Healthy);
        assert_eq!(a.typical_gap_seconds, None);
    }

    #[test]
    fn flags_an_established_source_gone_fully_dark_using_its_prior_cadence() {
        let prior_last = ago_min(500);
        let input = SourceInput {
            prior_gap_seconds: Some(900.0),
            prior_last_event_at: Some(prior_last),
            ..one(vec![])
        };
        let a = &assess_sources(&[input], now(), &DEFAULTS)[0];
        assert_eq!(a.status, Status::Silent);
        assert_eq!(a.last_event_at, Some(prior_last));
        assert_eq!(a.typical_gap_seconds, Some(900.0));
    }

    #[test]
    fn respects_the_floor_for_a_chatty_feed() {
        assert_eq!(status(one(steady(2, 30, 60))), Status::Healthy);
        assert_eq!(status(one(steady(2, 30, 180))), Status::Silent);
    }

    #[test]
    fn tolerates_a_daily_quiet_period_but_flags_a_long_one() {
        let daily = |last_ago_days: i64| {
            let mut out = Vec::new();
            for d in 0..10 {
                for i in 0..3 {
                    out.push(ago_min((d + last_ago_days) * 24 * 60 + i));
                }
            }
            out
        };
        assert_eq!(status(one(daily(1))), Status::Healthy);
        assert_eq!(status(one(daily(4))), Status::Silent);
    }

    #[test]
    fn humanizes_a_cadence() {
        assert_eq!(humanize_gap(None), "learning…");
        assert_eq!(humanize_gap(Some(900.0)), "~every 15m");
        assert_eq!(humanize_gap(Some(7200.0)), "~every 2h");
        assert_eq!(humanize_gap(Some(3.0 * 86_400.0)), "~every 3d");
    }

    #[test]
    fn a_silent_mail_names_the_last_event_and_the_cadence() {
        let input = SourceInput {
            prior_gap_seconds: Some(900.0),
            prior_last_event_at: Some(ago_min(500)),
            ..one(vec![])
        };
        let a = &assess_sources(&[input], now(), &DEFAULTS)[0];
        let (subject, html) = transition_mail("production", a, now());
        assert_eq!(subject, "🔕 Source silent: stripe (production)");
        assert!(
            html.contains("last event 8h ago, normally ~every 15m"),
            "{html}"
        );
    }
}
