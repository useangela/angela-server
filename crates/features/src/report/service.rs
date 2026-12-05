//! The daily report: per active workspace, the members who opted into it get
//! the PDF by e-mail (or, with no Resend key, it is written to disk).

use std::sync::Arc;

use chrono::{SubsecRound, Utc};
use nest_rs::core::injectable;
use nest_rs::seaorm::Repo;
use sea_orm::ColumnTrait;
use tracing::Instrument;
use uuid::Uuid;

use super::data::{self, Loaded, ReportData};
use super::pdf;
use crate::common::AngelaError;
use crate::common::mail::{Attachment, Delivery, Mailer};
use crate::entities::{IncidentStatus, financial_event, incident, reconciliation_run, workspace};
use crate::reconcile::service::{Subscription, db, subscriber_emails};

/// The most reconciled records the report lists.
const RECONCILED_LISTED: u64 = 200;

/// What one workspace's report did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DailyReportResult {
    pub workspace_id: Uuid,
    pub workspace_name: String,
    /// The recipients, comma-joined; `None` when nobody subscribed.
    pub to: Option<String>,
    pub open: usize,
    pub reconciled: usize,
    /// `resend`, `mock`, or `skipped (no subscribers)`.
    pub via: String,
    /// Where mock mode wrote the PDF.
    pub path: Option<String>,
}

#[injectable]
pub struct ReportService {
    #[inject]
    mailer: Arc<Mailer>,
}

impl ReportService {
    /// Build and deliver the report: for `workspace_id` alone, else for every
    /// active workspace.
    pub async fn run(
        &self,
        workspace_id: Option<Uuid>,
    ) -> Result<Vec<DailyReportResult>, AngelaError> {
        let span =
            tracing::info_span!(target: crate::TARGET, "daily_report", report_id = %Uuid::now_v7());
        self.run_all(workspace_id).instrument(span).await
    }

    async fn run_all(
        &self,
        workspace_id: Option<Uuid>,
    ) -> Result<Vec<DailyReportResult>, AngelaError> {
        let ids = match workspace_id {
            Some(id) => vec![id],
            None => Repo::<workspace::Entity>::unscoped()
                .filter(workspace::Column::OnboardingStatus.eq("active"))
                .order_by_asc(workspace::Column::CreatedAt)
                .all()
                .await
                .map_err(db("workspaces", "load workspaces"))?
                .into_iter()
                .map(|w| w.id)
                .collect(),
        };
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            let span =
                tracing::info_span!(target: crate::TARGET, "workspace_report", workspace_id = %id);
            out.push(self.report(id).instrument(span).await?);
        }
        Ok(out)
    }

    async fn report(&self, id: Uuid) -> Result<DailyReportResult, AngelaError> {
        // Recipients = whoever opted in; nobody opted in means nobody is mailed.
        let recipients = subscriber_emails(id, Subscription::DailyReport).await?;
        let data = build(id).await?;
        let result = |to: Option<String>, via: String, path: Option<String>| DailyReportResult {
            workspace_id: id,
            workspace_name: data.workspace_name.clone(),
            to,
            open: data.counts.open,
            reconciled: data.counts.reconciled,
            via,
            path,
        };
        if recipients.is_empty() {
            tracing::info!(target: crate::TARGET, code = "report_no_subscribers", "nobody subscribed — skipped");
            return Ok(result(None, "skipped (no subscribers)".to_owned(), None));
        }

        // Built once, sent once per subscriber.
        let pdf = pdf::render(&data);
        let (filename, subject, html) = (data.filename(), data.subject(), data.email_html());
        let mut last: Option<Delivery> = None;
        for to in &recipients {
            let attachment = Attachment {
                filename: &filename,
                content: &pdf,
            };
            last = Some(
                self.mailer
                    .send(to, &subject, &html, Some(attachment))
                    .await?,
            );
        }
        let (via, path) = match last {
            Some(Delivery::Mock { path }) => ("mock".to_owned(), path),
            Some(Delivery::Resend) => ("resend".to_owned(), None),
            None => ("none".to_owned(), None),
        };
        tracing::info!(
            target: crate::TARGET,
            open = data.counts.open,
            reconciled = data.counts.reconciled,
            subscribers = recipients.len(),
            via = %via,
            "report delivered",
        );
        Ok(result(Some(recipients.join(", ")), via, path))
    }
}

/// Gather everything the report needs for one workspace.
pub async fn build(id: Uuid) -> Result<ReportData, AngelaError> {
    use financial_event::Column as Ev;
    let workspace = Repo::<workspace::Entity>::unscoped_by_id(id)
        .one()
        .await
        .map_err(db("workspaces", "load workspace"))?;
    let run = Repo::<reconciliation_run::Entity>::unscoped()
        .filter(reconciliation_run::Column::WorkspaceId.eq(id))
        .order_by_desc(reconciliation_run::Column::StartedAt)
        .limit(1)
        .one()
        .await
        .map_err(db("reconciliation_runs", "load latest run"))?;
    let incidents = Repo::<incident::Entity>::unscoped()
        .filter(incident::Column::WorkspaceId.eq(id))
        .filter(incident::Column::Status.is_in([IncidentStatus::Open, IncidentStatus::Reopened]))
        .order_by_asc(incident::Column::CreatedAt)
        .all()
        .await
        .map_err(db("incidents", "load open incidents"))?;
    let reconciled = Repo::<financial_event::Entity>::unscoped()
        .filter(Ev::WorkspaceId.eq(id))
        .filter(Ev::ReconciledAt.is_not_null())
        .order_by_desc(Ev::OccurredAt)
        .limit(RECONCILED_LISTED)
        .all()
        .await
        .map_err(db("financial_events", "load reconciled"))?;
    let events_total = Repo::<financial_event::Entity>::unscoped()
        .filter(Ev::WorkspaceId.eq(id))
        .count()
        .await
        .map_err(db("financial_events", "count events"))?;
    Ok(data::shape(
        Loaded {
            workspace,
            run,
            incidents,
            reconciled,
            events_total,
        },
        Utc::now().trunc_subsecs(3),
    ))
}
