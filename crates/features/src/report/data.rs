//! What the daily report shows, shaped from the rows it reads — pure, so the
//! numbers and texts are tested without a database.

use std::collections::BTreeMap;

use chrono::{DateTime, FixedOffset, SecondsFormat, Utc};

use crate::common::money::display_amount;
use crate::entities::{financial_event, incident, reconciliation_run, workspace};
use crate::reconcile::engine::iso;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunSummary {
    pub started_at: DateTime<FixedOffset>,
    pub finished_at: Option<DateTime<FixedOffset>>,
    pub financial_events_scanned: i32,
    pub ledger_entries_scanned: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Counts {
    pub open: usize,
    pub by_severity: BTreeMap<String, usize>,
    pub reconciled: usize,
    pub events_total: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportIncident {
    pub kind: String,
    pub severity: String,
    pub subject: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconciledRecord {
    pub external_id: String,
    pub event_type: String,
    pub amount_minor: i64,
    pub currency: String,
    pub occurred_at: DateTime<FixedOffset>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReportData {
    pub workspace_name: String,
    pub stripe_account: Option<String>,
    pub generated_at: DateTime<Utc>,
    pub run: Option<RunSummary>,
    pub counts: Counts,
    pub incidents: Vec<ReportIncident>,
    pub reconciled: Vec<ReconciledRecord>,
}

/// What the report reads for one workspace.
pub struct Loaded {
    pub workspace: Option<workspace::Model>,
    /// The latest run, any environment.
    pub run: Option<reconciliation_run::Model>,
    /// Open and reopened incidents.
    pub incidents: Vec<incident::Model>,
    /// The latest reconciled events, newest first (at most 200).
    pub reconciled: Vec<financial_event::Model>,
    pub events_total: u64,
}

/// The incident types the report names in words; any other shows as stored.
pub fn label_for(kind: &str) -> &str {
    match kind {
        "payment_missing_ledger" => "Payment missing from ledger",
        "duplicate_ledger" => "Duplicate ledger entry",
        "missing_refund" => "Missing refund",
        "amount_mismatch" => "Amount mismatch",
        "currency_mismatch" => "Currency mismatch",
        other => other,
    }
}

/// `"20.00 USD"`.
pub fn money(minor: i64, currency: &str) -> String {
    display_amount(minor, currency)
}

pub fn shape(loaded: Loaded, generated_at: DateTime<Utc>) -> ReportData {
    let incidents: Vec<ReportIncident> = loaded
        .incidents
        .into_iter()
        .map(|i| {
            let kind = i.r#type.as_str().to_owned();
            let message = i
                .evidence
                .get("message")
                .and_then(|m| m.as_str())
                .map_or_else(|| label_for(&kind).to_owned(), str::to_owned);
            ReportIncident {
                severity: i.severity.as_str().to_owned(),
                subject: i.subject_external_id,
                message,
                kind,
            }
        })
        .collect();
    let mut by_severity = BTreeMap::new();
    for i in &incidents {
        *by_severity.entry(i.severity.clone()).or_insert(0) += 1;
    }
    let reconciled: Vec<ReconciledRecord> = loaded
        .reconciled
        .into_iter()
        .map(|e| ReconciledRecord {
            external_id: e.external_id,
            event_type: e.event_type.as_str().to_owned(),
            amount_minor: e.amount_minor,
            currency: e.currency,
            occurred_at: e.occurred_at,
        })
        .collect();
    let (workspace_name, stripe_account) = loaded.workspace.map_or_else(
        || ("workspace".to_owned(), None),
        |w| (w.name, w.stripe_account_id),
    );
    ReportData {
        workspace_name,
        stripe_account,
        generated_at,
        run: loaded.run.map(|r| RunSummary {
            started_at: r.started_at,
            finished_at: r.finished_at,
            financial_events_scanned: r.financial_events_scanned,
            ledger_entries_scanned: r.ledger_entries_scanned,
        }),
        counts: Counts {
            open: incidents.len(),
            by_severity,
            reconciled: reconciled.len(),
            events_total: loaded.events_total,
        },
        incidents,
        reconciled,
    }
}

impl ReportData {
    /// `generatedAt` as JS's `toISOString()` wrote it.
    pub fn generated_iso(&self) -> String {
        self.generated_at
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    }

    /// The report's date, `YYYY-MM-DD` (UTC).
    pub fn date(&self) -> String {
        self.generated_at.format("%Y-%m-%d").to_string()
    }

    /// `<slug of the workspace name>-<date>.pdf`.
    pub fn filename(&self) -> String {
        format!("{}-{}.pdf", slug(&self.workspace_name), self.date())
    }

    pub fn subject(&self) -> String {
        format!(
            "Reconciliation report — {} ({})",
            self.workspace_name,
            self.date()
        )
    }

    pub fn email_html(&self) -> String {
        format!(
            "<p>Daily reconciliation report for <strong>{}</strong> ({}).</p><p>{} open incident(s); {} records reconciled. Full report attached.</p>",
            self.workspace_name,
            self.date(),
            self.counts.open,
            self.counts.reconciled,
        )
    }

    pub fn severity_count(&self, severity: &str) -> usize {
        self.counts.by_severity.get(severity).copied().unwrap_or(0)
    }
}

/// `name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()`.
pub fn slug(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut in_run = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    out
}

/// A timestamp as the TS report printed it (PostgREST's text).
pub fn timestamp(t: &DateTime<FixedOffset>) -> String {
    iso(t)
}

#[cfg(test)]
pub(crate) mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use super::*;
    use crate::entities::{
        FinancialEventStatus, FinancialEventType, IncidentSeverity, IncidentStatus, IncidentType,
        RunStatus,
    };

    fn at(s: &str) -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339(s).unwrap_or_default()
    }

    fn incident(
        kind: IncidentType,
        severity: IncidentSeverity,
        evidence: serde_json::Value,
    ) -> incident::Model {
        incident::Model {
            id: Uuid::nil(),
            workspace_id: Uuid::nil(),
            r#type: kind,
            severity,
            status: IncidentStatus::Open,
            financial_event_id: None,
            ledger_entry_id: None,
            subject_external_id: Some("ch_1".into()),
            evidence,
            dedupe_key: "k".into(),
            first_run_id: None,
            last_seen_run_id: None,
            resolved_at: None,
            created_at: at("2026-01-01T00:00:00Z"),
            updated_at: at("2026-01-01T00:00:00Z"),
            disposition: "unreviewed".into(),
            disposed_by: None,
            disposed_at: None,
            disposition_note: None,
            environment: "test".into(),
        }
    }

    fn event(external_id: &str, minor: i64, currency: &str) -> financial_event::Model {
        financial_event::Model {
            id: Uuid::nil(),
            workspace_id: Uuid::nil(),
            source: "stripe".into(),
            event_type: FinancialEventType::Payment,
            external_id: external_id.into(),
            parent_external_id: None,
            amount_minor: minor,
            currency: currency.into(),
            status: FinancialEventStatus::Succeeded,
            occurred_at: at("2026-12-04T10:00:00+00:00"),
            reconciled_at: Some(at("2026-12-04T11:00:00+00:00")),
            raw_event_id: None,
            created_at: at("2026-12-04T10:00:00+00:00"),
            updated_at: at("2026-12-04T10:00:00+00:00"),
            fee_minor: None,
            trace_id: None,
            payout_id: None,
            environment: "test".into(),
            subscription_id: None,
        }
    }

    pub(crate) fn sample() -> ReportData {
        let ws = workspace::Model {
            id: Uuid::nil(),
            name: "Acme Corp, Ltd.".into(),
            created_at: at("2026-01-01T00:00:00Z"),
            updated_at: at("2026-01-01T00:00:00Z"),
            owner_user_id: None,
            onboarding_status: "active".into(),
            stripe_account_id: Some("acct_123".into()),
            payout_reconciliation: false,
        };
        let run = reconciliation_run::Model {
            id: Uuid::nil(),
            workspace_id: Uuid::nil(),
            status: RunStatus::Succeeded,
            window_start: None,
            window_end: None,
            started_at: at("2026-12-05T07:00:00+00:00"),
            finished_at: Some(at("2026-12-05T07:00:02.5+00:00")),
            financial_events_scanned: 40,
            ledger_entries_scanned: 38,
            incidents_created: 0,
            incidents_reopened: 0,
            incidents_resolved: 0,
            error_message: None,
            trigger_key: None,
            created_at: at("2026-12-05T07:00:00+00:00"),
            updated_at: at("2026-12-05T07:00:00+00:00"),
            environment: Some("test".into()),
        };
        shape(
            Loaded {
                workspace: Some(ws),
                run: Some(run),
                incidents: vec![
                    incident(
                        IncidentType::AmountMismatch,
                        IncidentSeverity::High,
                        json!({"message": "Stripe 20.00 USD vs ledger 19.00 USD"}),
                    ),
                    incident(
                        IncidentType::CurrencyMismatch,
                        IncidentSeverity::Critical,
                        json!({}),
                    ),
                    incident(
                        IncidentType::MissingDispute,
                        IncidentSeverity::High,
                        json!({"message": null}),
                    ),
                ],
                reconciled: vec![event("ch_1", 2000, "usd"), event("ch_2", 500, "jpy")],
                events_total: 42,
            },
            DateTime::parse_from_rfc3339("2026-12-05T08:00:00.123Z")
                .map(|d| d.to_utc())
                .unwrap_or_default(),
        )
    }

    #[test]
    fn shapes_counts_by_severity_and_falls_back_to_the_label() {
        let d = sample();
        assert_eq!(d.workspace_name, "Acme Corp, Ltd.");
        assert_eq!(d.stripe_account.as_deref(), Some("acct_123"));
        assert_eq!(d.counts.open, 3);
        assert_eq!(d.severity_count("high"), 2);
        assert_eq!(d.severity_count("critical"), 1);
        assert_eq!(d.severity_count("low"), 0);
        assert_eq!(d.counts.reconciled, 2);
        assert_eq!(d.counts.events_total, 42);
        assert_eq!(
            d.incidents[0].message,
            "Stripe 20.00 USD vs ledger 19.00 USD"
        );
        assert_eq!(d.incidents[1].message, "Currency mismatch");
        // A type the label table does not know shows as stored.
        assert_eq!(d.incidents[2].message, "missing_dispute");
        assert_eq!(d.run.as_ref().map(|r| r.financial_events_scanned), Some(40));
    }

    #[test]
    fn a_missing_workspace_reads_as_workspace() {
        let d = shape(
            Loaded {
                workspace: None,
                run: None,
                incidents: Vec::new(),
                reconciled: Vec::new(),
                events_total: 0,
            },
            Utc::now(),
        );
        assert_eq!(d.workspace_name, "workspace");
        assert_eq!(d.stripe_account, None);
        assert_eq!(d.run, None);
    }

    #[test]
    fn names_the_file_subject_and_body_as_the_ts_did() {
        let d = sample();
        assert_eq!(d.generated_iso(), "2026-12-05T08:00:00.123Z");
        assert_eq!(d.filename(), "acme-corp-ltd--2026-12-05.pdf");
        assert_eq!(
            d.subject(),
            "Reconciliation report — Acme Corp, Ltd. (2026-12-05)"
        );
        assert_eq!(
            d.email_html(),
            "<p>Daily reconciliation report for <strong>Acme Corp, Ltd.</strong> (2026-12-05).</p>\
             <p>3 open incident(s); 2 records reconciled. Full report attached.</p>"
        );
    }

    #[test]
    fn slugs_collapse_every_run_of_other_characters() {
        assert_eq!(slug("Acme Corp, Ltd."), "acme-corp-ltd-");
        assert_eq!(slug("ÉCOLE 42"), "-cole-42");
        assert_eq!(slug("plain"), "plain");
    }

    #[test]
    fn money_shows_the_currency_exponent() {
        assert_eq!(money(2000, "usd"), "20.00 USD");
        assert_eq!(money(500, "jpy"), "500 JPY");
    }
}
