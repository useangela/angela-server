//! angela's own settings, read from `<PREFIX>_APP__*`. The images set
//! `NESTRS_ENV_PREFIX=ANGELA`, so `ANGELA_APP__WORKSPACE_ID`, …

use std::path::PathBuf;
use std::time::Duration;

use nest_rs::config::{Bound, DurationBounds, Floor, Surface, config};
use nest_rs::core::Secret;

const LOOKBACK: DurationBounds = DurationBounds::secs(
    Floor::Units(Bound::new(
        60,
        "a shorter window reconciles nothing a tick could miss",
    )),
    Bound::new(
        90 * 24 * 3600,
        "past 90 days a run reloads more history than it can act on",
    ),
);

const GRACE: DurationBounds = DurationBounds::secs(
    Floor::Units(Bound::new(
        60,
        "a shorter grace flags money still in flight",
    )),
    Bound::new(
        30 * 24 * 3600,
        "past 30 days a missing entry is never flagged in time",
    ),
);

#[config(namespace = "app")]
#[derive(Clone)]
pub struct AngelaConfig {
    /// The deployment's own workspace: Stripe webhooks and an untagged ledger
    /// upload land here (single-tenant fallback).
    pub workspace_id: uuid::Uuid,
    /// How far back a reconcile run reloads already-reconciled events.
    #[config(bounds = LOOKBACK)]
    pub reconcile_lookback: Duration,
    /// How long money may stay unmatched before a "missing" rule flags it.
    #[config(bounds = GRACE)]
    pub reconcile_grace_period: Duration,
    /// Amount-match tolerance in basis points of the larger side (0 = exact).
    pub amount_tolerance_bps: f64,
    /// Absolute floor on the tolerance, in minor units.
    pub amount_tolerance_min_minor: i64,
    /// Accept `gross − processor fee == ledger` (a ledger booked net of fees).
    pub fee_net: bool,
    /// Stripe's webhook signing secret (`whsec_…`).
    pub stripe_webhook_secret: Option<Secret<String>>,
    /// Accept unsigned webhooks — local development only: open in a dev or test
    /// profile alone unless a deployment opens it in code.
    pub webhook_skip_signature: Surface,
    /// Slack incoming-webhook URL for run summaries; unset ⇒ none sent.
    pub slack_webhook_url: Option<Secret<String>>,
    /// Resend API key; unset ⇒ mock mode (emails logged, reports written to disk).
    pub resend_api_key: Option<Secret<String>>,
    /// The From of every email.
    pub report_from: String,
    /// Where mock mode writes report PDFs.
    pub report_out_dir: PathBuf,
}

impl Default for AngelaConfig {
    fn default() -> Self {
        Self {
            workspace_id: uuid::uuid!("00000000-0000-0000-0000-000000000001"),
            reconcile_lookback: Duration::from_secs(7 * 24 * 3600),
            reconcile_grace_period: Duration::from_secs(26 * 3600),
            amount_tolerance_bps: 0.0,
            amount_tolerance_min_minor: 0,
            fee_net: false,
            stripe_webhook_secret: None,
            webhook_skip_signature: Surface::default(),
            slack_webhook_url: None,
            resend_api_key: None,
            report_from: "angela <reports@angela.test>".to_owned(),
            report_out_dir: PathBuf::from("./out"),
        }
    }
}
