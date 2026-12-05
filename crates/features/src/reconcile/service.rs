//! The reconcile sweep: every active workspace × each of its environments gets
//! one run per hour bucket — open the run row, load the scope, run the pure
//! engine, write incidents and reconciled marks, close the run — then the
//! best-effort suspect-deploy and source-health passes.
//!
//! Transaction boundaries mirror the TS service's independent writes: the run
//! row is opened on its own, a run's work is one [`atomic`] block (a
//! transaction of its own on a pool tick, a savepoint inside a unit's
//! transaction), and the closing / failure bookkeeping is a block of its own,
//! so a failed run still leaves its `failed` row and one workspace's failure
//! never rolls back another's. Notifications go out after the block settled.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Instant;

use chrono::{DateTime, FixedOffset, SubsecRound, TimeDelta, Utc};
use nest_rs::core::injectable;
use nest_rs::database::{AtomicError, atomic};
use nest_rs::seaorm::{Insertion, Repo, RepoError};
use rust_decimal::Decimal;
use rust_decimal::prelude::{FromPrimitive, ToPrimitive};
use sea_orm::{ColumnTrait, Condition, Set};
use serde_json::json;
use tracing::Instrument;
use uuid::Uuid;

use super::engine::{AmountPolicy, EngineOptions, reconcile};
use super::source_health::{self, Side, SourceAssessment, SourceInput, Status};
use super::suspect::{self, Deploy, SuspectIncident};
use crate::common::AngelaError;
use crate::common::config::AngelaConfig;
use crate::common::mail::Mailer;
use crate::entities::{
    IncidentStatus, RunStatus, auth_user, deploy, financial_event, incident, ledger_entry,
    notification_pref, reconciliation_run, source_health as health_row, subscription,
    suspect_deploy, workspace, workspace_environment,
};

/// Sent in one `IN (…)` at most: far under Postgres' bind-parameter ceiling.
const IN_CHUNK: usize = 1000;

/// Receipts read per source when learning its cadence (the TS bound).
const CADENCE_SAMPLE: u64 = 1000;

/// What one workspace/environment run did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcileResult {
    pub run_id: Uuid,
    pub scanned_events: usize,
    pub scanned_ledgers: usize,
    pub created: usize,
    pub reopened: usize,
    pub resolved: usize,
}

/// A run's work, as its atomic block hands it back.
struct Outcome {
    scanned_events: usize,
    scanned_ledgers: usize,
    created: usize,
    reopened: usize,
    resolved: usize,
    /// `(type, subject)` of every incident opened, for the e-mail.
    opened: Vec<(String, String)>,
}

/// Which notification a subscriber opted into.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Subscription {
    IncidentEmail,
    DailyReport,
}

#[injectable]
pub struct ReconcileService {
    #[inject]
    config: Arc<AngelaConfig>,
    #[inject]
    mailer: Arc<Mailer>,
    http: reqwest::Client,
}

impl ReconcileService {
    /// Reconcile every active workspace × every one of its environments — what
    /// the cron calls. A `trigger_key` overrides the per-hour dedupe key (as
    /// `<key>:<environment>`); the cron passes none, so each tick keeps its own
    /// hour bucket.
    pub async fn sweep(
        &self,
        trigger_key: Option<&str>,
    ) -> Result<Vec<ReconcileResult>, AngelaError> {
        let span = tracing::info_span!(target: crate::TARGET, "reconcile_sweep", sweep_id = %Uuid::now_v7());
        self.run_sweep(trigger_key).instrument(span).await
    }

    async fn run_sweep(
        &self,
        trigger_key: Option<&str>,
    ) -> Result<Vec<ReconcileResult>, AngelaError> {
        let started = Instant::now();
        let workspaces = atomically(async {
            Repo::<workspace::Entity>::unscoped()
                .filter(workspace::Column::OnboardingStatus.eq("active"))
                .order_by_asc(workspace::Column::CreatedAt)
                .all()
                .await
                .map_err(db("workspaces", "load workspaces"))
        })
        .await?;

        let mut results = Vec::new();
        let mut failed = 0_usize;
        for w in &workspaces {
            for environment in self.environments_of(w.id).await {
                let key = trigger_key.map(|k| format!("{k}:{environment}"));
                match self
                    .run_once(Some(w.id), Some(&environment), key.as_deref())
                    .await
                {
                    Ok(result) => {
                        results.extend(result);
                        self.detect_suspect_deploys(w.id, &environment, now_ms())
                            .await;
                        self.assess_source_health(w.id, &environment, now_ms())
                            .await;
                    }
                    Err(err) => {
                        // One workspace/environment never sinks the rest of the sweep.
                        failed += 1;
                        tracing::error!(
                            target: crate::TARGET,
                            code = err.code(),
                            class = ?err.class(),
                            workspace_id = %w.id,
                            environment = %environment,
                            "workspace/environment run failed (sweep continues)",
                        );
                    }
                }
            }
        }
        tracing::info!(
            target: crate::TARGET,
            pairs = results.len(),
            failed,
            incidents_created = results.iter().map(|r| r.created).sum::<usize>(),
            duration_ms = millis(started),
            "sweep complete",
        );
        Ok(results)
    }

    /// A workspace's environment slugs; `test` alone when it has none, or when
    /// they cannot be read (said at `warn`).
    async fn environments_of(&self, ws: Uuid) -> Vec<String> {
        let loaded = atomically(async {
            Repo::<workspace_environment::Entity>::unscoped()
                .filter(workspace_environment::Column::WorkspaceId.eq(ws))
                .order_by_asc(workspace_environment::Column::CreatedAt)
                .all()
                .await
                .map_err(db("workspace_environments", "load environments"))
        })
        .await;
        let slugs: Vec<String> = match loaded {
            Ok(rows) => rows.into_iter().map(|e| e.slug).collect(),
            Err(err) => {
                tracing::warn!(
                    target: crate::TARGET,
                    code = err.code(),
                    workspace_id = %ws,
                    "load environments failed — falling back to test",
                );
                Vec::new()
            }
        };
        if slugs.is_empty() {
            vec!["test".to_owned()]
        } else {
            slugs
        }
    }

    /// One run: the deployment's own workspace and `test` unless named, keyed
    /// `<hour bucket>:<environment>` unless a key is given. `None` when a run
    /// already holds the key (a re-fired tick).
    pub async fn run_once(
        &self,
        workspace_id: Option<Uuid>,
        environment: Option<&str>,
        trigger_key: Option<&str>,
    ) -> Result<Option<ReconcileResult>, AngelaError> {
        let ws = workspace_id.unwrap_or(self.config.workspace_id);
        let environment = environment.unwrap_or("test").to_owned();
        let now = now_ms();
        let trigger_key =
            trigger_key.map_or_else(|| trigger_key_for(now, &environment), str::to_owned);
        let span = tracing::info_span!(
            target: crate::TARGET,
            "reconcile_run",
            workspace_id = %ws,
            environment = %environment,
            trigger_key = %trigger_key,
            run_id = tracing::field::Empty,
        );
        self.run(ws, environment, now, trigger_key)
            .instrument(span)
            .await
    }

    async fn run(
        &self,
        ws: Uuid,
        environment: String,
        now: DateTime<Utc>,
        trigger_key: String,
    ) -> Result<Option<ReconcileResult>, AngelaError> {
        let started = Instant::now();
        let lookback_start = now - delta(self.config.reconcile_lookback);

        // Open the run, idempotent per (workspace, trigger_key).
        let open = reconciliation_run::ActiveModel {
            workspace_id: Set(ws),
            environment: Set(Some(environment.clone())),
            status: Set(RunStatus::Running),
            window_start: Set(Some(lookback_start.fixed_offset())),
            window_end: Set(Some(now.fixed_offset())),
            trigger_key: Set(Some(trigger_key.clone())),
            ..Default::default()
        };
        let opened = atomically(async {
            Repo::<reconciliation_run::Entity>::insert_unscoped_or_existing(
                open,
                [
                    reconciliation_run::Column::WorkspaceId,
                    reconciliation_run::Column::TriggerKey,
                ],
            )
            .await
            .map_err(db("reconciliation_runs", "open run"))
        })
        .await?;
        let run_id = match opened {
            Insertion::New(run) => run.id,
            Insertion::Existing(_) => {
                tracing::info!(target: crate::TARGET, code = "run_duplicate_tick", "run already exists — skipping");
                return Ok(None);
            }
        };
        tracing::Span::current().record("run_id", tracing::field::display(run_id));
        tracing::info!(
            target: crate::TARGET,
            window_start = %lookback_start.to_rfc3339(),
            window_end = %now.to_rfc3339(),
            "run opened",
        );

        let worked = atomically(self.work(ws, &environment, now, lookback_start, run_id)).await;
        let outcome = match worked {
            Ok(outcome) => outcome,
            Err(err) => {
                let err = err.with_context(
                    &crate::ctx!("workspace_id" => ws, "environment" => environment.as_str()),
                );
                tracing::error!(
                    target: crate::TARGET,
                    code = err.code(),
                    class = ?err.class(),
                    duration_ms = millis(started),
                    "run failed",
                );
                self.mark_failed(run_id, &err).await;
                return Err(err);
            }
        };

        self.mark_succeeded(run_id, &outcome).await;
        tracing::info!(
            target: crate::TARGET,
            scanned_events = outcome.scanned_events,
            scanned_ledgers = outcome.scanned_ledgers,
            incidents_created = outcome.created,
            incidents_reopened = outcome.reopened,
            incidents_resolved = outcome.resolved,
            duration_ms = millis(started),
            "run succeeded",
        );

        if outcome.created + outcome.reopened > 0
            && let Some(url) = &self.config.slack_webhook_url
        {
            let text = slack_text(&trigger_key, &outcome);
            if let Err(err) = self.notify_slack(url.expose_secret(), text).await {
                tracing::warn!(target: crate::TARGET, code = err.code(), "slack notify failed (run unaffected)");
            }
        }
        if outcome.created > 0 {
            self.notify_new_incidents(ws, &environment, outcome.created, &outcome.opened)
                .await;
        }

        Ok(Some(ReconcileResult {
            run_id,
            scanned_events: outcome.scanned_events,
            scanned_ledgers: outcome.scanned_ledgers,
            created: outcome.created,
            reopened: outcome.reopened,
            resolved: outcome.resolved,
        }))
    }

    /// Everything a run writes, as one block.
    async fn work(
        &self,
        ws: Uuid,
        environment: &str,
        now: DateTime<Utc>,
        lookback_start: DateTime<Utc>,
        run_id: Uuid,
    ) -> Result<Outcome, AngelaError> {
        use financial_event::Column as Ev;

        // Candidate events (unreconciled OR recent) + every ledger row.
        let events = Repo::<financial_event::Entity>::unscoped()
            .filter(Ev::WorkspaceId.eq(ws))
            .filter(Ev::Environment.eq(environment))
            .filter(
                Condition::any()
                    .add(Ev::ReconciledAt.is_null())
                    .add(Ev::OccurredAt.gte(lookback_start.fixed_offset())),
            )
            .order_by_asc(Ev::CreatedAt)
            .all()
            .await
            .map_err(db("financial_events", "load events"))?;

        let ledgers = Repo::<ledger_entry::Entity>::unscoped()
            .filter(ledger_entry::Column::WorkspaceId.eq(ws))
            .filter(ledger_entry::Column::Environment.eq(environment))
            .order_by_asc(ledger_entry::Column::CreatedAt)
            .order_by_asc(ledger_entry::Column::SourceRowNum)
            .all()
            .await
            .map_err(db("ledger_entries", "load ledgers"))?;

        // Live subscriptions only — the missed-charge rule is about money that
        // should still be arriving.
        let subscriptions = Repo::<subscription::Entity>::unscoped()
            .filter(subscription::Column::WorkspaceId.eq(ws))
            .filter(subscription::Column::Environment.eq(environment))
            .filter(subscription::Column::Status.is_in(["active", "past_due"]))
            .all()
            .await
            .map_err(db("subscriptions", "load subscriptions"))?;

        let ws_text = ws.to_string();
        let result = reconcile(
            &events,
            &ledgers,
            &EngineOptions {
                workspace_id: &ws_text,
                now: now.fixed_offset(),
                grace_period: delta(self.config.reconcile_grace_period),
                amount_policy: AmountPolicy {
                    tolerance_bps: self.config.amount_tolerance_bps,
                    tolerance_min_minor: self.config.amount_tolerance_min_minor,
                    fee_net: self.config.fee_net,
                },
                subscriptions: &subscriptions,
            },
        );

        // Existing incidents drive insert-vs-update-vs-skip.
        let existing: HashMap<String, (Uuid, IncidentStatus)> =
            Repo::<incident::Entity>::unscoped()
                .filter(incident::Column::WorkspaceId.eq(ws))
                .filter(incident::Column::Environment.eq(environment))
                .all()
                .await
                .map_err(db("incidents", "load incidents"))?
                .into_iter()
                .map(|row| (row.dedupe_key, (row.id, row.status)))
                .collect();

        let seen: HashSet<&str> = result
            .incidents
            .iter()
            .map(|i| i.dedupe_key.as_str())
            .collect();
        let mut to_insert = Vec::new();
        let mut reopened = 0_usize;
        for inc in &result.incidents {
            match existing.get(&inc.dedupe_key) {
                None => to_insert.push(inc),
                // Respect a human mute.
                Some((_, IncidentStatus::Ignored)) => {}
                Some((id, status)) => {
                    let mut patch = incident::ActiveModel {
                        severity: Set(inc.severity),
                        evidence: Set(inc.evidence.clone()),
                        last_seen_run_id: Set(Some(run_id)),
                        financial_event_id: Set(inc.financial_event_id),
                        ledger_entry_id: Set(inc.ledger_entry_id),
                        ..Default::default()
                    };
                    if *status == IncidentStatus::Resolved {
                        patch.status = Set(IncidentStatus::Reopened);
                        patch.resolved_at = Set(None);
                        reopened += 1;
                    }
                    Repo::<incident::Entity>::update_many(patch, incident::Column::Id.eq(*id))
                        .await
                        .map_err(|e| {
                            db("incidents", "update incident")(e)
                                .with("incident_id", id.to_string())
                                .with("dedupe_key", inc.dedupe_key.as_str())
                        })?;
                }
            }
        }
        let created = to_insert.len();
        for inc in &to_insert {
            let row = incident::ActiveModel {
                workspace_id: Set(ws),
                environment: Set(environment.to_owned()),
                r#type: Set(inc.kind),
                severity: Set(inc.severity),
                status: Set(IncidentStatus::Open),
                financial_event_id: Set(inc.financial_event_id),
                ledger_entry_id: Set(inc.ledger_entry_id),
                subject_external_id: Set(Some(inc.subject_external_id.clone())),
                evidence: Set(inc.evidence.clone()),
                dedupe_key: Set(inc.dedupe_key.clone()),
                first_run_id: Set(Some(run_id)),
                last_seen_run_id: Set(Some(run_id)),
                ..Default::default()
            };
            Repo::<incident::Entity>::insert_unscoped(row)
                .await
                .map_err(|e| db("incidents", "insert incidents")(e).with("count", created))?;
        }

        // Auto-resolve open/reopened incidents this run did not see. Safe: an
        // entity still in trouble is always reloaded (its event stays
        // unreconciled; every ledger row is loaded each run).
        let resolve: Vec<Uuid> = existing
            .iter()
            .filter(|(key, (_, status))| {
                matches!(status, IncidentStatus::Open | IncidentStatus::Reopened)
                    && !seen.contains(key.as_str())
            })
            .map(|(_, (id, _))| *id)
            .collect();
        for ids in resolve.chunks(IN_CHUNK) {
            let patch = incident::ActiveModel {
                status: Set(IncidentStatus::Resolved),
                resolved_at: Set(Some(now.fixed_offset())),
                last_seen_run_id: Set(Some(run_id)),
                ..Default::default()
            };
            Repo::<incident::Entity>::update_many(
                patch,
                incident::Column::Id.is_in(ids.iter().copied()),
            )
            .await
            .map_err(|e| db("incidents", "auto-resolve")(e).with("count", resolve.len()))?;
        }

        // Clean matches are reconciled; mismatched events stay unreconciled.
        for (ids, at, op) in [
            (
                &result.clean_event_ids,
                Some(now.fixed_offset()),
                "mark reconciled",
            ),
            (&result.incident_event_ids, None, "unmark reconciled"),
        ] {
            for chunk in ids.chunks(IN_CHUNK) {
                let patch = financial_event::ActiveModel {
                    reconciled_at: Set(at),
                    ..Default::default()
                };
                Repo::<financial_event::Entity>::update_many(
                    patch,
                    Ev::Id.is_in(chunk.iter().copied()),
                )
                .await
                .map_err(db("financial_events", op))?;
            }
        }

        Ok(Outcome {
            scanned_events: events.len(),
            scanned_ledgers: ledgers.len(),
            created,
            reopened,
            resolved: resolve.len(),
            opened: to_insert
                .iter()
                .map(|i| (i.kind.as_str().to_owned(), i.subject_external_id.clone()))
                .collect(),
        })
    }

    /// The work landed; only the bookkeeping may fail here — said, never
    /// failing the run, so it does not look stuck at `running` silently.
    async fn mark_succeeded(&self, run_id: Uuid, o: &Outcome) {
        let patch = reconciliation_run::ActiveModel {
            status: Set(RunStatus::Succeeded),
            finished_at: Set(Some(Utc::now().fixed_offset())),
            financial_events_scanned: Set(count(o.scanned_events)),
            ledger_entries_scanned: Set(count(o.scanned_ledgers)),
            incidents_created: Set(count(o.created)),
            incidents_reopened: Set(count(o.reopened)),
            incidents_resolved: Set(count(o.resolved)),
            ..Default::default()
        };
        if let Err(err) = close_run(run_id, patch, "mark succeeded").await {
            tracing::warn!(
                target: crate::TARGET,
                code = "run_status_stuck",
                cause = err.code(),
                "could not mark run succeeded — it will look stuck at 'running'",
            );
        }
    }

    /// Keeps the stable code on the row, so a failed run in the UI joins its
    /// log lines by code + run id.
    async fn mark_failed(&self, run_id: Uuid, err: &AngelaError) {
        let patch = reconciliation_run::ActiveModel {
            status: Set(RunStatus::Failed),
            finished_at: Set(Some(Utc::now().fixed_offset())),
            error_message: Set(Some(failure_message(err))),
            ..Default::default()
        };
        if let Err(err) = close_run(run_id, patch, "mark failed").await {
            tracing::error!(
                target: crate::TARGET,
                code = "run_status_stuck",
                cause = err.code(),
                "could not mark run failed — it will look stuck at 'running'",
            );
        }
    }

    async fn notify_slack(&self, url: &str, text: String) -> Result<(), AngelaError> {
        let slack = |message: String| {
            AngelaError::transient("upstream_unavailable", message).with("upstream", "slack")
        };
        let res = self
            .http
            .post(url)
            .json(&json!({ "text": text }))
            .send()
            .await
            .map_err(|e| slack(nest_rs::core::error_message(&e)))?;
        let status = res.status();
        if !status.is_success() {
            return Err(slack(format!("slack responded {}", status.as_u16()))
                .with("status", i64::from(status.as_u16())));
        }
        Ok(())
    }

    /// E-mail whoever opted in that a run opened incidents. Best-effort: a
    /// failed send never fails the run.
    async fn notify_new_incidents(
        &self,
        ws: Uuid,
        environment: &str,
        created: usize,
        opened: &[(String, String)],
    ) {
        let sent = async {
            let to = subscriber_emails(ws, Subscription::IncidentEmail).await?;
            if to.is_empty() {
                return Ok(());
            }
            let name = atomically(async {
                Repo::<workspace::Entity>::unscoped_by_id(ws)
                    .one()
                    .await
                    .map_err(db("workspaces", "load workspace"))
            })
            .await?
            .map_or_else(|| "your workspace".to_owned(), |w| w.name);
            let (subject, html) = incident_mail(&name, environment, created, opened);
            for address in &to {
                self.mailer.send(address, &subject, &html, None).await?;
            }
            Ok::<_, AngelaError>(())
        };
        if let Err(err) = sent.await {
            tracing::warn!(target: crate::TARGET, code = err.code(), "incident notification failed (run unaffected)");
        }
    }

    /// Load recent data for one (workspace, environment), detect suspect
    /// deploys, persist them, and e-mail newly detected ones. Best-effort.
    pub async fn detect_suspect_deploys(&self, ws: Uuid, environment: &str, now: DateTime<Utc>) {
        if let Err(err) = self.try_detect_suspect_deploys(ws, environment, now).await {
            tracing::warn!(
                target: crate::TARGET,
                code = err.code(),
                class = ?err.class(),
                workspace_id = %ws,
                "suspect-deploy detection failed (run unaffected)",
            );
        }
    }

    async fn try_detect_suspect_deploys(
        &self,
        ws: Uuid,
        environment: &str,
        now: DateTime<Utc>,
    ) -> Result<(), AngelaError> {
        let t = suspect::DEFAULTS;
        let since = (now - TimeDelta::days(t.lookback_days + t.max_window_days + 1)).fixed_offset();
        let deploys_since = (now - TimeDelta::days(t.lookback_days)).fixed_offset();

        let loaded = atomically(async {
            let deploys = Repo::<deploy::Entity>::unscoped()
                .filter(deploy::Column::WorkspaceId.eq(ws))
                .filter(deploy::Column::Environment.eq(environment))
                .filter(deploy::Column::DeployedAt.gte(deploys_since))
                .order_by_asc(deploy::Column::DeployedAt)
                .all()
                .await
                .map_err(db("deploys", "load deploys"))?;
            if deploys.is_empty() {
                return Ok(None);
            }
            // Incidents joined to their event's occurred_at + amount; one
            // without an event is left out, as the embed left it out.
            let incidents = Repo::<incident::Entity>::unscoped()
                .filter(incident::Column::WorkspaceId.eq(ws))
                .filter(incident::Column::Environment.eq(environment))
                .filter(incident::Column::CreatedAt.gte(since))
                .all()
                .await
                .map_err(db("incidents", "load incidents"))?;
            let event_ids: Vec<Uuid> = incidents
                .iter()
                .filter_map(|i| i.financial_event_id)
                .collect();
            let mut by_id = HashMap::new();
            for chunk in event_ids.chunks(IN_CHUNK) {
                for ev in Repo::<financial_event::Entity>::unscoped()
                    .filter(financial_event::Column::Id.is_in(chunk.iter().copied()))
                    .all()
                    .await
                    .map_err(db("financial_events", "load incident events"))?
                {
                    by_id.insert(ev.id, ev);
                }
            }
            let incidents: Vec<SuspectIncident> = incidents
                .into_iter()
                .filter_map(|i| {
                    let ev = by_id.get(&i.financial_event_id?)?;
                    Some(SuspectIncident {
                        incident_type: i.r#type.as_str().to_owned(),
                        occurred_at: ev.occurred_at,
                        amount_minor: Some(ev.amount_minor),
                        currency: Some(ev.currency.clone()),
                    })
                })
                .collect();
            let events: Vec<DateTime<FixedOffset>> = Repo::<financial_event::Entity>::unscoped()
                .filter(financial_event::Column::WorkspaceId.eq(ws))
                .filter(financial_event::Column::Environment.eq(environment))
                .filter(financial_event::Column::OccurredAt.gte(since))
                .all()
                .await
                .map_err(db("financial_events", "load events"))?
                .into_iter()
                .map(|e| e.occurred_at)
                .collect();
            let recorded: HashSet<(Uuid, String)> = Repo::<suspect_deploy::Entity>::unscoped()
                .filter(suspect_deploy::Column::WorkspaceId.eq(ws))
                .filter(suspect_deploy::Column::Environment.eq(environment))
                .all()
                .await
                .map_err(db("suspect_deploys", "load suspects"))?
                .into_iter()
                .map(|s| (s.deploy_id, s.incident_type))
                .collect();
            let deploys: Vec<Deploy> = deploys
                .into_iter()
                .map(|d| Deploy {
                    id: d.id,
                    deployed_at: d.deployed_at,
                })
                .collect();
            Ok(Some((deploys, incidents, events, recorded)))
        })
        .await?;
        let Some((deploys, incidents, events, recorded)) = loaded else {
            return Ok(());
        };

        let findings =
            suspect::find_suspects(&deploys, &incidents, &events, now.fixed_offset(), &t);
        for f in &findings {
            let is_new = !recorded.contains(&(f.deploy_id, f.incident_type.clone()));
            let mut row = suspect_deploy::ActiveModel {
                workspace_id: Set(ws),
                environment: Set(environment.to_owned()),
                deploy_id: Set(f.deploy_id),
                incident_type: Set(f.incident_type.clone()),
                before_rate: Set(decimal(f.before_rate)),
                after_rate: Set(decimal(f.after_rate)),
                incident_count: Set(count(f.incident_count)),
                impact: Set(json!(f.impact)),
                ..Default::default()
            };
            if is_new {
                row.notified_at = Set(Some(Utc::now().fixed_offset()));
            }
            atomically(async {
                Repo::<suspect_deploy::Entity>::upsert_unscoped(
                    row,
                    [
                        suspect_deploy::Column::WorkspaceId,
                        suspect_deploy::Column::DeployId,
                        suspect_deploy::Column::IncidentType,
                    ],
                )
                .await
                .map_err(db("suspect_deploys", "upsert suspect"))
            })
            .await?;
            if is_new {
                let (subject, html) = suspect::suspect_mail(environment, f);
                self.mail_subscribers(ws, &subject, &html).await?;
            }
        }
        Ok(())
    }

    /// Assess every source for one (workspace, environment), persist health,
    /// and notify on healthy↔silent transitions. Best-effort.
    pub async fn assess_source_health(&self, ws: Uuid, environment: &str, now: DateTime<Utc>) {
        if let Err(err) = self.try_assess_source_health(ws, environment, now).await {
            tracing::warn!(
                target: crate::TARGET,
                code = err.code(),
                class = ?err.class(),
                workspace_id = %ws,
                environment = %environment,
                "source-health assessment failed (run unaffected)",
            );
        }
    }

    async fn try_assess_source_health(
        &self,
        ws: Uuid,
        environment: &str,
        now: DateTime<Utc>,
    ) -> Result<(), AngelaError> {
        let lookback_start =
            (now - TimeDelta::days(source_health::DEFAULTS.lookback_days)).fixed_offset();

        let (prior, inputs) = atomically(async {
            // 1. Prior state — cadence, last receipt and status.
            let prior: HashMap<String, health_row::Model> = Repo::<health_row::Entity>::unscoped()
                .filter(health_row::Column::WorkspaceId.eq(ws))
                .filter(health_row::Column::Environment.eq(environment))
                .all()
                .await
                .map_err(db("source_health", "load prior"))?
                .into_iter()
                .map(|r| (r.source.clone(), r))
                .collect();

            // 2. Candidates: processor sources seen over the lookback, the
            //    ledger feed if present, and every source already tracked (so a
            //    fully dark one is still judged).
            let mut candidates: Vec<(String, Side)> =
                processor_sources(ws, environment, lookback_start)
                    .await?
                    .into_iter()
                    .map(|s| (s, Side::Processor))
                    .collect();
            let has_ledger = Repo::<ledger_entry::Entity>::unscoped()
                .filter(ledger_entry::Column::WorkspaceId.eq(ws))
                .filter(ledger_entry::Column::Environment.eq(environment))
                .filter(ledger_entry::Column::CreatedAt.gte(lookback_start))
                .exists()
                .await
                .map_err(db("ledger_entries", "probe ledger"))?;
            if has_ledger || prior.contains_key("ledger") {
                candidates.push(("ledger".to_owned(), Side::Ledger));
            }
            let mut tracked: Vec<&health_row::Model> = prior.values().collect();
            tracked.sort_by(|a, b| a.source.cmp(&b.source));
            for row in tracked {
                if !candidates.iter().any(|(s, _)| *s == row.source) {
                    candidates.push((row.source.clone(), Side::parse(&row.side)));
                }
            }

            // 3. Each candidate's recent receipts, bounded.
            let mut inputs = Vec::with_capacity(candidates.len());
            for (source, side) in candidates {
                let timestamps = receipts(ws, environment, &source, side, lookback_start).await?;
                let p = prior.get(&source);
                inputs.push(SourceInput {
                    source,
                    side,
                    timestamps,
                    prior_gap_seconds: p
                        .and_then(|p| p.typical_gap_seconds)
                        .and_then(|g| g.to_f64()),
                    prior_last_event_at: p.and_then(|p| p.last_event_at),
                });
            }
            Ok((prior, inputs))
        })
        .await?;
        if inputs.is_empty() {
            return Ok(());
        }

        // 4. Assess, 5. persist and notify transitions.
        let at = now.fixed_offset();
        for a in source_health::assess_sources(&inputs, at, &source_health::DEFAULTS) {
            let was_silent = prior
                .get(&a.source)
                .is_some_and(|p| p.status == Status::Silent.as_str());
            let transition = transition(was_silent, a.status);
            atomically(async {
                Repo::<health_row::Entity>::upsert_unscoped(
                    health_row_of(ws, environment, &a, transition, at),
                    [
                        health_row::Column::WorkspaceId,
                        health_row::Column::Environment,
                        health_row::Column::Source,
                    ],
                )
                .await
                .map_err(db("source_health", "upsert health"))
            })
            .await?;
            if transition.is_some() {
                let (subject, html) = source_health::transition_mail(environment, &a, at);
                self.mail_subscribers(ws, &subject, &html).await?;
            }
        }
        Ok(())
    }

    /// Mail `subject`/`html` to every `incident_email` subscriber.
    async fn mail_subscribers(
        &self,
        ws: Uuid,
        subject: &str,
        html: &str,
    ) -> Result<(), AngelaError> {
        for to in subscriber_emails(ws, Subscription::IncidentEmail).await? {
            self.mailer.send(&to, subject, html, None).await?;
        }
        Ok(())
    }
}

/// A healthy↔silent change, if any: `Some(Silent)` going dark, `Some(Healthy)` resuming.
fn transition(was_silent: bool, now: Status) -> Option<Status> {
    match (was_silent, now) {
        (false, Status::Silent) => Some(Status::Silent),
        (true, Status::Healthy) => Some(Status::Healthy),
        _ => None,
    }
}

/// The row a source's assessment upserts: the transition stamps alone set
/// `silent_since` / `notified_at` / `resolved_at`, every other upsert leaves them.
fn health_row_of(
    ws: Uuid,
    environment: &str,
    a: &SourceAssessment,
    transition: Option<Status>,
    at: DateTime<FixedOffset>,
) -> health_row::ActiveModel {
    let mut row = health_row::ActiveModel {
        workspace_id: Set(ws),
        environment: Set(environment.to_owned()),
        source: Set(a.source.clone()),
        side: Set(a.side.as_str().to_owned()),
        last_event_at: Set(a.last_event_at),
        typical_gap_seconds: Set(a.typical_gap_seconds.map(decimal)),
        event_count: Set(count(a.event_count)),
        status: Set(a.status.as_str().to_owned()),
        updated_at: Set(at),
        ..Default::default()
    };
    match transition {
        Some(Status::Silent) => {
            row.silent_since = Set(Some(at));
            row.notified_at = Set(Some(at));
            row.resolved_at = Set(None);
        }
        Some(Status::Healthy) => {
            row.silent_since = Set(None);
            row.resolved_at = Set(Some(at));
        }
        None => {}
    }
    row
}

/// The distinct processor sources that received events since `since`, one
/// probe per source found (a loose index scan through `Repo`).
async fn processor_sources(
    ws: Uuid,
    environment: &str,
    since: DateTime<FixedOffset>,
) -> Result<Vec<String>, AngelaError> {
    use financial_event::Column as Ev;
    let mut found: Vec<String> = Vec::new();
    loop {
        let next = Repo::<financial_event::Entity>::unscoped()
            .filter(Ev::WorkspaceId.eq(ws))
            .filter(Ev::Environment.eq(environment))
            .filter(Ev::CreatedAt.gte(since))
            .apply_if((!found.is_empty()).then_some(&found), |q, seen| {
                q.filter(Ev::Source.is_not_in(seen.iter().cloned()))
            })
            .order_by_asc(Ev::Source)
            .limit(1)
            .one()
            .await
            .map_err(db("financial_events", "load sources"))?;
        match next {
            Some(ev) => found.push(ev.source),
            None => return Ok(found),
        }
    }
}

/// A source's receipt times (`created_at`) since `since`, newest first, bounded.
async fn receipts(
    ws: Uuid,
    environment: &str,
    source: &str,
    side: Side,
    since: DateTime<FixedOffset>,
) -> Result<Vec<DateTime<FixedOffset>>, AngelaError> {
    Ok(match side {
        Side::Ledger => Repo::<ledger_entry::Entity>::unscoped()
            .filter(ledger_entry::Column::WorkspaceId.eq(ws))
            .filter(ledger_entry::Column::Environment.eq(environment))
            .filter(ledger_entry::Column::CreatedAt.gte(since))
            .order_by_desc(ledger_entry::Column::CreatedAt)
            .limit(CADENCE_SAMPLE)
            .all()
            .await
            .map_err(db("ledger_entries", "load receipts"))?
            .into_iter()
            .map(|r| r.created_at)
            .collect(),
        Side::Processor => Repo::<financial_event::Entity>::unscoped()
            .filter(financial_event::Column::WorkspaceId.eq(ws))
            .filter(financial_event::Column::Environment.eq(environment))
            .filter(financial_event::Column::CreatedAt.gte(since))
            .filter(financial_event::Column::Source.eq(source))
            .order_by_desc(financial_event::Column::CreatedAt)
            .limit(CADENCE_SAMPLE)
            .all()
            .await
            .map_err(db("financial_events", "load receipts"))?
            .into_iter()
            .map(|r| r.created_at)
            .collect(),
    })
}

/// The e-mail addresses of a workspace's members who opted into `which`, in
/// one block of its own.
pub(crate) async fn subscriber_emails(
    ws: Uuid,
    which: Subscription,
) -> Result<Vec<String>, AngelaError> {
    atomically(async {
        let flag = match which {
            Subscription::IncidentEmail => notification_pref::Column::IncidentEmail,
            Subscription::DailyReport => notification_pref::Column::DailyReport,
        };
        let users: Vec<Uuid> = Repo::<notification_pref::Entity>::unscoped()
            .filter(notification_pref::Column::WorkspaceId.eq(ws))
            .filter(flag.eq(true))
            .order_by_asc(notification_pref::Column::UpdatedAt)
            .all()
            .await
            .map_err(db("notification_prefs", "load subscribers"))?
            .into_iter()
            .map(|p| p.user_id)
            .collect();
        if users.is_empty() {
            return Ok(Vec::new());
        }
        let mut emails: HashMap<Uuid, String> = HashMap::new();
        for chunk in users.chunks(IN_CHUNK) {
            for u in Repo::<auth_user::Entity>::unscoped()
                .filter(auth_user::Column::Id.is_in(chunk.iter().copied()))
                .all()
                .await
                .map_err(db("users", "load subscriber emails"))?
            {
                if let Some(email) = u.email.filter(|e| !e.is_empty()) {
                    emails.insert(u.id, email);
                }
            }
        }
        Ok(users.iter().filter_map(|u| emails.remove(u)).collect())
    })
    .await
}

/// Close a run with `patch`, in a block of its own.
async fn close_run(
    run_id: Uuid,
    patch: reconciliation_run::ActiveModel,
    op: &'static str,
) -> Result<u64, AngelaError> {
    atomically(async {
        Repo::<reconciliation_run::Entity>::update_many(
            patch,
            reconciliation_run::Column::Id.eq(run_id),
        )
        .await
        .map_err(db("reconciliation_runs", op))
    })
    .await
}

/// What an [`atomic`] block fails with: the work's error, or the block's own.
struct Failed(AngelaError);

impl From<AngelaError> for Failed {
    fn from(err: AngelaError) -> Self {
        Self(err)
    }
}

impl From<AtomicError> for Failed {
    fn from(err: AtomicError) -> Self {
        Self(match err {
            AtomicError::Unsupported => AngelaError::internal("internal_error", err.to_string()),
            other => AngelaError::transient("db_error", other.to_string()),
        })
    }
}

/// Run `work` atomically — a savepoint inside the ambient transaction, or a
/// transaction of its own on the pool: `Ok` keeps its writes, `Err` rolls them
/// back alone.
pub(crate) async fn atomically<T: Send>(
    work: impl Future<Output = Result<T, AngelaError>> + Send,
) -> Result<T, AngelaError> {
    atomic(async move { Ok::<_, Failed>(work.await?) })
        .await
        .map_err(|Failed(err)| err)
}

/// Classifies a data-layer failure, naming the table and the operation.
pub(crate) fn db(table: &'static str, op: &'static str) -> impl Fn(RepoError) -> AngelaError {
    move |e| AngelaError::from_repo(&e, &crate::ctx!("table" => table, "op" => op))
}

/// What a failed run stores in `error_message`: `[code] message`.
pub fn failure_message(err: &AngelaError) -> String {
    format!("[{}] {}", err.code(), err.message())
}

/// The stable per-hour key, so a double-fired tick cannot open two runs:
/// `2026-07-12T14`.
pub fn hour_bucket(now: DateTime<Utc>) -> String {
    now.format("%Y-%m-%dT%H").to_string()
}

/// The default trigger key: `<hour bucket>:<environment>`.
pub fn trigger_key_for(now: DateTime<Utc>, environment: &str) -> String {
    format!("{}:{environment}", hour_bucket(now))
}

/// The Slack summary of a run.
fn slack_text(trigger_key: &str, o: &Outcome) -> String {
    format!(
        "*Reconciliation {trigger_key}* — scanned {} events / {} ledger rows\n:rotating_light: {} new · :recycle: {} reopened · :white_check_mark: {} resolved",
        o.scanned_events, o.scanned_ledgers, o.created, o.reopened, o.resolved,
    )
}

/// The new-incidents e-mail: `(subject, html)`. Lists the first five.
pub fn incident_mail(
    workspace_name: &str,
    environment: &str,
    created: usize,
    opened: &[(String, String)],
) -> (String, String) {
    let plural = if created == 1 { "" } else { "s" };
    let list: String = opened
        .iter()
        .take(5)
        .map(|(kind, subject)| {
            format!(
                "<li>{} — <code>{subject}</code></li>",
                kind.replace('_', " ")
            )
        })
        .collect();
    let more = if created > 5 {
        format!("<p>…and {} more.</p>", created - 5)
    } else {
        String::new()
    };
    (
        format!("{created} new incident{plural} — {workspace_name} ({environment})"),
        format!(
            "<p><strong>{created}</strong> new incident{plural} in <strong>{workspace_name}</strong> ({environment}).</p><ul>{list}</ul>{more}"
        ),
    )
}

/// Now, to the millisecond, as the TS service's `new Date()` was.
fn now_ms() -> DateTime<Utc> {
    Utc::now().trunc_subsecs(3)
}

fn delta(d: std::time::Duration) -> TimeDelta {
    TimeDelta::from_std(d).unwrap_or(TimeDelta::MAX)
}

fn millis(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn count(n: usize) -> i32 {
    i32::try_from(n).unwrap_or(i32::MAX)
}

/// A rate or cadence as the `numeric` column takes it: its shortest decimal
/// form, as JSON carried the TS number.
fn decimal(x: f64) -> Decimal {
    Decimal::from_str(&x.to_string())
        .ok()
        .or_else(|| Decimal::from_f64(x))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(created: usize, reopened: usize, resolved: usize) -> Outcome {
        Outcome {
            scanned_events: 12,
            scanned_ledgers: 9,
            created,
            reopened,
            resolved,
            opened: Vec::new(),
        }
    }

    #[test]
    fn the_hour_bucket_keys_a_run_per_hour_and_environment() {
        let at = DateTime::parse_from_rfc3339("2026-07-12T14:59:59.999Z").map(|d| d.to_utc());
        let at = at.unwrap_or_default();
        assert_eq!(hour_bucket(at), "2026-07-12T14");
        assert_eq!(
            trigger_key_for(at, "production"),
            "2026-07-12T14:production"
        );
    }

    #[test]
    fn a_failed_run_stores_its_code_then_its_message() {
        let e = AngelaError::transient("db_timeout", "statement timed out");
        assert_eq!(failure_message(&e), "[db_timeout] statement timed out");
    }

    #[test]
    fn an_atomic_block_outside_any_unit_is_an_internal_error() {
        let Failed(e) = Failed::from(AtomicError::Unsupported);
        assert_eq!(e.code(), "internal_error");
        let Failed(e) = Failed::from(AtomicError::Escaped);
        assert_eq!(e.code(), "db_error");
        assert!(e.retryable());
    }

    #[test]
    fn the_slack_summary_names_the_run_and_its_counts() {
        assert_eq!(
            slack_text("2026-07-12T14:test", &outcome(2, 1, 3)),
            "*Reconciliation 2026-07-12T14:test* — scanned 12 events / 9 ledger rows\n\
             :rotating_light: 2 new · :recycle: 1 reopened · :white_check_mark: 3 resolved"
        );
    }

    #[test]
    fn the_incident_mail_lists_five_and_counts_the_rest() {
        let opened: Vec<(String, String)> = (0..7)
            .map(|i| ("payment_missing_ledger".to_owned(), format!("ch_{i}")))
            .collect();
        let (subject, html) = incident_mail("Acme", "production", 7, &opened);
        assert_eq!(subject, "7 new incidents — Acme (production)");
        assert!(html.starts_with(
            "<p><strong>7</strong> new incidents in <strong>Acme</strong> (production).</p><ul>"
        ));
        assert_eq!(html.matches("<li>").count(), 5);
        assert!(html.contains("<li>payment missing ledger — <code>ch_0</code></li>"));
        assert!(html.ends_with("</ul><p>…and 2 more.</p>"));

        let (subject, html) = incident_mail("Acme", "test", 1, &opened[..1]);
        assert_eq!(subject, "1 new incident — Acme (test)");
        assert!(html.ends_with("</ul>"));
    }

    #[test]
    fn a_transition_is_a_change_of_status_only() {
        assert_eq!(transition(false, Status::Silent), Some(Status::Silent));
        assert_eq!(transition(true, Status::Healthy), Some(Status::Healthy));
        assert_eq!(transition(true, Status::Silent), None);
        assert_eq!(transition(false, Status::Healthy), None);
    }

    #[test]
    fn a_rate_is_stored_in_its_shortest_decimal_form() {
        assert_eq!(decimal(0.1).to_string(), "0.1");
        assert_eq!(decimal(1.0 / 3.0).to_string(), "0.3333333333333333");
        assert_eq!(decimal(7200.0).to_string(), "7200");
    }
}

/// Runs against the local Postgres (`ANGELA_TEST_DATABASE_URL`, else the dev
/// stack's `localhost:54322/postgres`) on a fresh workspace it deletes after; a
/// database that cannot be reached skips it.
#[cfg(test)]
mod db_tests {
    use std::future::Future;

    use chrono::TimeDelta;
    use nest_rs::core::module;
    use nest_rs::database::{ExecutorScope, TransactionPolicy, UnitOfWork, UnitSpec, run_unit};
    use nest_rs::seaorm::{Repo, SeaOrmConfig, SeaOrmDatabaseModule};
    use nest_rs::testing::TestApp;
    use sea_orm::{ColumnTrait, Set};
    use uuid::Uuid;

    use super::ReconcileService;
    use crate::common::AngelaError;
    use crate::common::config::AngelaConfig;
    use crate::entities::{
        FinancialEventStatus, FinancialEventType, IncidentStatus, IncidentType, LedgerEntryType,
        RunStatus, financial_event, incident, ledger_entry, reconciliation_run, source_health,
        workspace,
    };
    use crate::reconcile::ReconcileModule;

    const URL: &str = "postgres://postgres:postgres@localhost:54322/postgres?sslmode=disable";
    const POOL_UNIT: nest_rs::core::operation_log::Unit =
        nest_rs::core::unit!("features.tick", target: "features", kind: Internal);

    #[module(imports = [SeaOrmDatabaseModule, ReconcileModule])]
    struct Harness;

    async fn boot() -> Option<TestApp> {
        #[allow(
            clippy::disallowed_methods,
            reason = "the suite's own database override"
        )]
        let url = std::env::var("ANGELA_TEST_DATABASE_URL").unwrap_or_else(|_| URL.to_owned());
        let Ok(db) = sea_orm::Database::connect(url.as_str()).await else {
            eprintln!("skipped: no Postgres at the test database URL");
            return None;
        };
        let app = TestApp::builder()
            .module::<Harness>()
            .provide(db)
            .provide(SeaOrmConfig::default())
            .provide(AngelaConfig::default())
            .build()
            .await
            .expect("the harness boots");
        Some(app)
    }

    /// `body` in a unit on the pool, as the hourly tick runs it.
    async fn on_pool<T: Send>(
        app: &TestApp,
        body: impl Future<Output = Result<T, AngelaError>> + Send,
    ) -> Result<T, AngelaError> {
        let binding = app
            .container()
            .get_dyn::<dyn UnitOfWork>()
            .expect("a unit of work is bound");
        run_unit(
            Some(&binding),
            UnitSpec::new(POOL_UNIT, ExecutorScope::Job, TransactionPolicy::Pool),
            body,
            Result::is_ok,
            |unhonoured| panic!("the unit could not be honoured: {unhonoured}"),
        )
        .await
    }

    fn days_ago(days: i64) -> chrono::DateTime<chrono::FixedOffset> {
        (chrono::Utc::now() - TimeDelta::days(days)).fixed_offset()
    }

    async fn event(ws: Uuid, env: &str, external_id: &str, minor: i64) -> Result<(), AngelaError> {
        Repo::<financial_event::Entity>::insert_unscoped(financial_event::ActiveModel {
            id: Set(Uuid::new_v4()),
            workspace_id: Set(ws),
            source: Set("stripe".into()),
            event_type: Set(FinancialEventType::Payment),
            external_id: Set(external_id.into()),
            amount_minor: Set(minor),
            currency: Set("usd".into()),
            status: Set(FinancialEventStatus::Succeeded),
            occurred_at: Set(days_ago(3)),
            environment: Set(env.into()),
            ..Default::default()
        })
        .await
        .map(drop)
        .map_err(super::db("financial_events", "seed"))
    }

    async fn ledger(ws: Uuid, env: &str, reference: &str, minor: i64) -> Result<(), AngelaError> {
        Repo::<ledger_entry::Entity>::insert_unscoped(ledger_entry::ActiveModel {
            id: Set(Uuid::new_v4()),
            workspace_id: Set(ws),
            external_ref: Set(reference.into()),
            entry_type: Set(LedgerEntryType::Payment),
            amount_minor: Set(minor),
            currency: Set("usd".into()),
            occurred_at: Set(days_ago(3)),
            environment: Set(env.into()),
            ..Default::default()
        })
        .await
        .map(drop)
        .map_err(super::db("ledger_entries", "seed"))
    }

    async fn runs(ws: Uuid) -> Vec<reconciliation_run::Model> {
        Repo::<reconciliation_run::Entity>::unscoped()
            .filter(reconciliation_run::Column::WorkspaceId.eq(ws))
            .all()
            .await
            .expect("runs read")
    }

    async fn incidents(ws: Uuid) -> Vec<incident::Model> {
        Repo::<incident::Entity>::unscoped()
            .filter(incident::Column::WorkspaceId.eq(ws))
            .all()
            .await
            .expect("incidents read")
    }

    /// Everything the test wrote, children first.
    async fn clean(ws: Uuid) -> Result<(), AngelaError> {
        let gone = super::db("cleanup", "delete");
        for row in incidents(ws).await {
            Repo::<incident::Entity>::delete(row).await.map_err(&gone)?;
        }
        for row in Repo::<financial_event::Entity>::unscoped()
            .filter(financial_event::Column::WorkspaceId.eq(ws))
            .all()
            .await
            .map_err(&gone)?
        {
            Repo::<financial_event::Entity>::delete(row)
                .await
                .map_err(&gone)?;
        }
        for row in Repo::<ledger_entry::Entity>::unscoped()
            .filter(ledger_entry::Column::WorkspaceId.eq(ws))
            .all()
            .await
            .map_err(&gone)?
        {
            Repo::<ledger_entry::Entity>::delete(row)
                .await
                .map_err(&gone)?;
        }
        for row in runs(ws).await {
            Repo::<reconciliation_run::Entity>::delete(row)
                .await
                .map_err(&gone)?;
        }
        if let Some(w) = Repo::<workspace::Entity>::unscoped_by_id(ws)
            .one()
            .await
            .map_err(&gone)?
        {
            // source_health rows go with it (on delete cascade).
            Repo::<workspace::Entity>::delete(w).await.map_err(&gone)?;
        }
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_run_opens_writes_resolves_reopens_and_fails_against_postgres() {
        let Some(app) = boot().await else { return };
        let svc = app
            .container()
            .get::<ReconcileService>()
            .expect("the service is provided");
        let ws = Uuid::new_v4();
        let env = "rust-port-test";

        app.system_unit(|| async {
            Repo::<workspace::Entity>::insert_unscoped(workspace::ActiveModel {
                id: Set(ws),
                name: Set(format!("rust port test {ws}")),
                ..Default::default()
            })
            .await
            .map_err(super::db("workspaces", "seed"))?;
            event(ws, env, "ch_a", 2000).await?; // no ledger: missing
            event(ws, env, "ch_b", 1000).await?; // booked: clean
            event(ws, env, "ch_c", 1500).await?; // booked short: mismatch
            ledger(ws, env, "ch_b", 1000).await?;
            ledger(ws, env, "ch_c", 1400).await?;
            Ok::<_, AngelaError>(())
        })
        .await
        .expect("seeded");

        // 1. On the pool, as the tick runs it.
        let first = on_pool(&app, svc.run_once(Some(ws), Some(env), Some("t1")))
            .await
            .expect("the run succeeds")
            .expect("the run opens");
        assert_eq!((first.scanned_events, first.scanned_ledgers), (3, 2));
        assert_eq!((first.created, first.reopened, first.resolved), (2, 0, 0));

        // A re-fired tick opens nothing.
        let again = on_pool(&app, svc.run_once(Some(ws), Some(env), Some("t1")))
            .await
            .expect("no failure");
        assert_eq!(again, None);

        let (run_rows, opened) = app
            .system_unit(|| async { Ok::<_, AngelaError>((runs(ws).await, incidents(ws).await)) })
            .await
            .expect("read back");
        assert_eq!(run_rows.len(), 1);
        assert_eq!(run_rows[0].status, RunStatus::Succeeded);
        assert_eq!(run_rows[0].incidents_created, 2);
        assert_eq!(run_rows[0].environment.as_deref(), Some(env));
        assert!(run_rows[0].finished_at.is_some());
        let mut kinds: Vec<IncidentType> = opened.iter().map(|i| i.r#type).collect();
        kinds.sort_by_key(|k| k.as_str());
        assert_eq!(
            kinds,
            [
                IncidentType::AmountMismatch,
                IncidentType::PaymentMissingLedger
            ]
        );
        assert!(
            opened
                .iter()
                .all(|i| i.first_run_id == Some(first.run_id) && i.status == IncidentStatus::Open)
        );

        // 2. In a unit's transaction (savepoints): ch_a gets booked, the
        //    mismatch is resolved by hand — the run resolves one, reopens one.
        let mismatch = opened
            .iter()
            .find(|i| i.r#type == IncidentType::AmountMismatch)
            .map(|i| i.id);
        app.system_unit(|| async {
            ledger(ws, env, "ch_a", 2000).await?;
            let patch = incident::ActiveModel {
                status: Set(IncidentStatus::Resolved),
                ..Default::default()
            };
            Repo::<incident::Entity>::update_many(patch, incident::Column::Id.is_in(mismatch))
                .await
                .map_err(super::db("incidents", "seed"))?;
            Ok::<_, AngelaError>(())
        })
        .await
        .expect("fixed");
        let second = app
            .system_unit(|| svc.run_once(Some(ws), Some(env), Some("t2")))
            .await
            .expect("the run succeeds")
            .expect("the run opens");
        assert_eq!(
            (second.created, second.reopened, second.resolved),
            (0, 1, 1)
        );
        let after = app
            .system_unit(|| async { Ok::<_, AngelaError>(incidents(ws).await) })
            .await
            .expect("read back");
        let status_of = |k: IncidentType| after.iter().find(|i| i.r#type == k).map(|i| i.status);
        assert_eq!(
            status_of(IncidentType::AmountMismatch),
            Some(IncidentStatus::Reopened)
        );
        assert_eq!(
            status_of(IncidentType::PaymentMissingLedger),
            Some(IncidentStatus::Resolved)
        );

        // Source health is learned for the processor and the ledger feed.
        on_pool(&app, async {
            svc.assess_source_health(ws, env, chrono::Utc::now()).await;
            Ok(())
        })
        .await
        .expect("assessed");
        let health = app
            .system_unit(|| async {
                Repo::<source_health::Entity>::unscoped()
                    .filter(source_health::Column::WorkspaceId.eq(ws))
                    .all()
                    .await
                    .map_err(super::db("source_health", "read"))
            })
            .await
            .expect("read back");
        let mut sources: Vec<(&str, &str)> = health
            .iter()
            .map(|h| (h.source.as_str(), h.status.as_str()))
            .collect();
        sources.sort_unstable();
        assert_eq!(sources, [("ledger", "healthy"), ("stripe", "healthy")]);

        // 3. A run that fails: two refs normalizing to one dedupe key. Its work
        //    rolls back alone; the run row is closed `failed` with its code.
        let fail_env = "rust-port-test-fail";
        app.system_unit(|| async {
            event(ws, fail_env, "CH_X", 100).await?;
            event(ws, fail_env, "ch_x", 100).await?;
            ledger(ws, fail_env, "ch_y", 100).await
        })
        .await
        .expect("seeded");
        let failed = app
            .system_unit(|| async {
                Ok::<_, AngelaError>(svc.run_once(Some(ws), Some(fail_env), Some("t3")).await)
            })
            .await
            .expect("the unit commits what the sweep would");
        let err = failed.expect_err("the run fails");
        assert_eq!(err.code(), "unique_violation");
        let (run_rows, all) = app
            .system_unit(|| async { Ok::<_, AngelaError>((runs(ws).await, incidents(ws).await)) })
            .await
            .expect("read back");
        let failed_row = run_rows
            .iter()
            .find(|r| r.environment.as_deref() == Some(fail_env))
            .expect("the failed run is kept");
        assert_eq!(failed_row.status, RunStatus::Failed);
        assert!(
            failed_row
                .error_message
                .as_deref()
                .is_some_and(|m| m.starts_with("[unique_violation] ")),
            "{:?}",
            failed_row.error_message
        );
        assert!(
            all.iter().all(|i| i.environment == env),
            "the failed run's incidents rolled back"
        );

        // The report reads the same workspace.
        let data = app
            .system_unit(|| crate::report::service::build(ws))
            .await
            .expect("built");
        assert_eq!(data.counts.open, 1);
        assert_eq!(data.counts.reconciled, 2);
        assert_eq!(data.counts.events_total, 5);
        assert!(crate::report::pdf::render(&data).starts_with(b"%PDF"));

        app.system_unit(|| clean(ws)).await.expect("cleaned up");
        app.close().await;
    }
}
