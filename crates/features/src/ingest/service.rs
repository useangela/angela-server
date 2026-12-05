//! SDK ingest: authenticate the key, dedupe through `raw_events`, write the
//! processor or ledger row. One bad event never sinks the batch (207), but a
//! retryable failure fails the whole batch (503) so the SDK retries it — every
//! write is idempotent, so the retry re-accepts the rest as dedup hits.
//!
//! Each method runs inside the request's unit of work: a 2xx commits, anything
//! else rolls back. Each event runs in its own savepoint, so a failed write
//! takes its dedupe marker with it — the TS service's compensating delete,
//! without the window where the delete itself could fail.

use std::collections::BTreeSet;

use chrono::{DateTime, FixedOffset, Utc};
use nest_rs::core::injectable;
use nest_rs::database::atomic;
use nest_rs::seaorm::{Insertion, Repo};
use sea_orm::{ActiveValue::Set, ColumnTrait, Condition};
use serde_json::{Value, json};
use uuid::Uuid;

use super::validate::{
    MAX_CLIENT_EVENTS, MAX_EVENTS, Side, clean_release, parse_batch, text, truthy, validate_event,
};
use crate::common::environment::clean_environment;
use crate::common::keys::{KeyKind, bearer, hash_api_key, key_prefix};
use crate::common::{AngelaError, Context};
use crate::ctx;
use crate::entities::{
    FinancialEventStatus, FinancialEventType, LedgerEntryType, api_key, client_event, deploy,
    financial_event, ledger_entry, payout, raw_event, subscription, workspace_environment,
};
use crate::ledger::parse::parse_timestamp;

/// Who presented the key. The plaintext key never leaves [`IngestService::authenticate`].
#[derive(Debug, Clone)]
pub struct Principal {
    pub workspace_id: Uuid,
    /// The key's default environment: the fallback when an event names none.
    pub environment: Option<String>,
    pub key_id: Uuid,
}

/// A reply: status and JSON body. The controller adds `x-request-id`.
#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

impl Reply {
    fn ok(status: u16, body: Value) -> Self {
        Self { status, body }
    }

    /// The classified failure as the wire carries it, logged once.
    pub fn failure(err: &AngelaError, request_id: &str) -> Self {
        log_failure("request failed", err);
        Self {
            status: err.status(),
            body: err.body(Some(request_id)),
        }
    }
}

fn log_failure(what: &'static str, err: &AngelaError) {
    let fields = err.to_json();
    if err.status() >= 500 {
        tracing::error!(target: crate::TARGET, code = err.code(), err = %fields, "{what}");
    } else {
        tracing::warn!(target: crate::TARGET, code = err.code(), err = %fields, "{what}");
    }
}

fn repo(context: Context) -> impl Fn(nest_rs::seaorm::RepoError) -> AngelaError {
    move |e| AngelaError::from_repo(&e, &context)
}

/// A timestamp field the caller sent: absent or null ⇒ `None`; anything
/// Postgres would refuse is refused here with the code it would have earned.
fn timestamp(
    v: Option<&Value>,
    column: &'static str,
    context: &Context,
) -> Result<Option<DateTime<FixedOffset>>, AngelaError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => parse_timestamp(s)
            .map(Some)
            .ok_or_else(|| AngelaError::invalid_timestamp(column, s, context)),
        Some(other) => Err(AngelaError::invalid_timestamp(
            column,
            &other.to_string(),
            context,
        )),
    }
}

fn now() -> DateTime<FixedOffset> {
    Utc::now().fixed_offset()
}

#[injectable]
pub struct IngestService;

impl IngestService {
    /// Authenticate a presented key. A database failure here is ours, not a bad
    /// key: it is transient, so the SDK keeps retrying a perfectly good key.
    pub async fn authenticate(
        &self,
        authorization: Option<&str>,
        expect: KeyKind,
    ) -> Result<Principal, AngelaError> {
        let key = bearer(authorization);
        if !key.starts_with(expect.tag()) {
            let message = match expect {
                KeyKind::Publishable => "a publishable key (ag_pk_…) is required",
                KeyKind::Secret => "missing or malformed API key",
            };
            return Err(AngelaError::auth("missing_api_key", message));
        }
        let row = Repo::<api_key::Entity>::unscoped()
            .filter(api_key::Column::KeyPrefix.eq(key_prefix(key)))
            .filter(api_key::Column::KeyHash.eq(hash_api_key(key)))
            .one()
            .await
            .map_err(repo(ctx! { "table" => "api_keys" }))?;
        let revoked = || {
            let which = if expect == KeyKind::Publishable {
                "publishable "
            } else {
                ""
            };
            AngelaError::auth(
                "invalid_api_key",
                format!("invalid or revoked {which}API key"),
            )
        };
        let row = row.filter(|r| r.status == "active").ok_or_else(revoked)?;
        if expect == KeyKind::Publishable && row.kind != "publishable" {
            return Err(AngelaError::auth(
                "wrong_key_kind",
                "invalid or revoked publishable key",
            ));
        }
        let principal = Principal {
            workspace_id: row.workspace_id,
            environment: row.env_slug.clone(),
            key_id: row.id,
        };
        tracing::Span::current().record("workspace_id", principal.workspace_id.to_string());
        if expect == KeyKind::Secret {
            touch_last_used(row.id).await;
        }
        Ok(principal)
    }

    /// `POST /v1/events`.
    pub async fn ingest(&self, authorization: Option<&str>, raw: &[u8], request_id: &str) -> Reply {
        let started = std::time::Instant::now();
        let principal = match self.authenticate(authorization, KeyKind::Secret).await {
            Ok(p) => p,
            Err(e) => return Reply::failure(&e, request_id),
        };
        let events = match parse_batch(raw, MAX_EVENTS) {
            Ok(events) => events,
            Err(e) => return Reply::failure(&e, request_id),
        };
        tracing::info!(
            target: crate::TARGET,
            workspace_id = %principal.workspace_id,
            key_id = %principal.key_id,
            event_count = events.len(),
            "ingest batch received",
        );

        let mut results = Vec::with_capacity(events.len());
        let mut seen_envs = BTreeSet::new();
        let (mut accepted, mut rejected) = (0_usize, 0_usize);
        let mut retryable: Option<AngelaError> = None;
        for e in &events {
            // Environment is a per-event, free-form tag (Sentry's model): the
            // key's env_slug is only a fallback, "production" the last default.
            let environment = clean_environment(e.get("environment"))
                .or_else(|| principal.environment.clone())
                .unwrap_or_else(|| "production".to_owned());
            let outcome = atomic(ingest_one(principal.workspace_id, &environment, e)).await;
            match outcome {
                Ok(dedup) => {
                    seen_envs.insert(environment.clone());
                    results.push(json!({ "event_id": e.get("event_id"), "status": "accepted", "dedup": dedup }));
                    accepted += 1;
                    if dedup {
                        // "accepted, dedup:true" for an event never written is
                        // exactly how an event goes missing behind a 200.
                        tracing::info!(target: crate::TARGET, code = "dedup_hit", environment, event_id = ?e.get("event_id"), "event deduped");
                    }
                }
                Err(err) => {
                    results.push(json!({
                        "event_id": e.get("event_id"),
                        "status": "rejected",
                        "error": err.message(),
                        "code": err.code(),
                        "retryable": err.retryable(),
                    }));
                    rejected += 1;
                    log_failure("event rejected", &err);
                    if err.retryable() && retryable.is_none() {
                        retryable = Some(err);
                    }
                }
            }
        }

        register_environments(principal.workspace_id, &seen_envs).await;

        let duration_ms = started.elapsed().as_millis();
        if let Some(err) = retryable {
            // Never flatten a retryable failure into a per-event rejection: the
            // SDKs treat 2xx-with-rejections as terminal, so a database blip
            // would silently discard money events a retry would have saved.
            tracing::error!(target: crate::TARGET, code = err.code(), accepted, rejected, duration_ms, "ingest batch failed with a retryable error — asking the client to retry");
            let mut body = err.body(Some(request_id));
            if let Some(map) = body.as_object_mut() {
                map.insert("accepted".into(), accepted.into());
                map.insert("rejected".into(), rejected.into());
            }
            return Reply::ok(err.status(), body);
        }
        tracing::info!(target: crate::TARGET, accepted, rejected, duration_ms, "ingest batch complete");
        Reply::ok(
            if rejected > 0 { 207 } else { 200 },
            json!({ "accepted": accepted, "rejected": rejected, "results": results }),
        )
    }

    /// `POST /v1/client-events`: browser breadcrumbs under a publishable key,
    /// joined to backend records by `trace_id`.
    pub async fn client_events(
        &self,
        authorization: Option<&str>,
        raw: &[u8],
        request_id: &str,
    ) -> Reply {
        match self.write_client_events(authorization, raw).await {
            Ok(accepted) => Reply::ok(200, json!({ "accepted": accepted })),
            Err(e) => Reply::failure(&e, request_id),
        }
    }

    async fn write_client_events(
        &self,
        authorization: Option<&str>,
        raw: &[u8],
    ) -> Result<usize, AngelaError> {
        let principal = self
            .authenticate(authorization, KeyKind::Publishable)
            .await?;
        let events = parse_batch(raw, MAX_CLIENT_EVENTS)?;
        let ws = principal.workspace_id;
        let context = ctx! { "workspace_id" => ws.to_string(), "table" => "client_events" };
        let mut rows = Vec::new();
        let mut seen_envs = BTreeSet::new();
        let mut skipped = 0_usize;
        for ev in &events {
            let (Some(trace_id), Some(name)) = (
                text(ev.get("trace_id")).filter(|_| truthy(ev.get("trace_id"))),
                text(ev.get("name")).filter(|_| truthy(ev.get("name"))),
            ) else {
                skipped += 1; // malformed breadcrumbs are dropped, not fatal
                continue;
            };
            let environment = clean_environment(ev.get("environment"))
                .or_else(|| principal.environment.clone())
                .unwrap_or_else(|| "production".to_owned());
            seen_envs.insert(environment.clone());
            let occurred_at =
                timestamp(ev.get("occurred_at"), "occurred_at", &context)?.unwrap_or_else(now);
            rows.push(client_event::ActiveModel {
                workspace_id: Set(ws),
                environment: Set(environment),
                trace_id: Set(trace_id),
                name: Set(name),
                reference: Set(ev
                    .get("reference")
                    .filter(|v| !v.is_null())
                    .map(|v| text(Some(v)).unwrap_or_else(|| v.to_string()))),
                data: Set(ev
                    .get("data")
                    .filter(|v| !v.is_null())
                    .cloned()
                    .unwrap_or_else(|| json!({}))),
                occurred_at: Set(occurred_at),
                ..Default::default()
            });
        }
        if skipped > 0 {
            tracing::warn!(target: crate::TARGET, code = "invalid_breadcrumb", skipped, "dropped malformed breadcrumbs");
        }
        if rows.is_empty() {
            return Err(
                AngelaError::validation("invalid_breadcrumb", "no valid breadcrumbs")
                    .with("workspace_id", ws.to_string())
                    .with("received", events.len()),
            );
        }
        let accepted = rows.len();
        // One statement for the batch, as the TS insert was: all or nothing.
        atomic(async {
            for row in rows {
                Repo::<client_event::Entity>::insert_unscoped(row)
                    .await
                    .map_err(repo(context.clone()))?;
            }
            Ok::<_, AngelaError>(())
        })
        .await?;
        register_environments(ws, &seen_envs).await;
        tracing::info!(target: crate::TARGET, accepted, skipped, "client breadcrumbs accepted");
        Ok(accepted)
    }

    /// `POST /v1/deploys`: a release marker reconcile and the dashboard
    /// annotate incidents against.
    pub async fn deploy(&self, authorization: Option<&str>, raw: &[u8], request_id: &str) -> Reply {
        match self.record_deploy(authorization, raw).await {
            Ok(id) => Reply::ok(200, json!({ "id": id })),
            Err(e) => Reply::failure(&e, request_id),
        }
    }

    async fn record_deploy(
        &self,
        authorization: Option<&str>,
        raw: &[u8],
    ) -> Result<Uuid, AngelaError> {
        let principal = self.authenticate(authorization, KeyKind::Secret).await?;
        let payload: Value = serde_json::from_slice(raw).map_err(|_| {
            AngelaError::validation("invalid_json", "invalid JSON").with("bytes", raw.len())
        })?;
        let release = clean_release(payload.get("release")).ok_or_else(|| {
            AngelaError::validation("invalid_release", "a non-empty release label is required")
        })?;
        let environment = clean_environment(payload.get("environment"))
            .or_else(|| principal.environment.clone())
            .unwrap_or_else(|| "production".to_owned());
        let source = if payload.get("source").and_then(Value::as_str) == Some("sdk") {
            "sdk"
        } else {
            "api"
        };
        // An unparseable deployed_at falls back to now, as before.
        let deployed_at = payload
            .get("deployed_at")
            .and_then(Value::as_str)
            .and_then(parse_timestamp)
            .unwrap_or_else(now);
        let row = Repo::<deploy::Entity>::insert_unscoped(deploy::ActiveModel {
            workspace_id: Set(principal.workspace_id),
            environment: Set(environment.clone()),
            release: Set(release.clone()),
            deployed_at: Set(deployed_at),
            source: Set(source.to_owned()),
            ..Default::default()
        })
        .await
        .map_err(repo(
            ctx! { "workspace_id" => principal.workspace_id.to_string(), "table" => "deploys" },
        ))?;
        tracing::info!(target: crate::TARGET, environment, release, source, "deploy recorded");
        Ok(row.id)
    }
}

/// Best-effort: a failed `last_used_at` stamp never fails an authenticated
/// request. Its own savepoint keeps a failure from poisoning the unit.
async fn touch_last_used(key_id: Uuid) {
    let stamped = atomic(async {
        Repo::<api_key::Entity>::update_many_unscoped(
            api_key::ActiveModel {
                last_used_at: Set(Some(now())),
                ..Default::default()
            },
            Condition::all().add(api_key::Column::Id.eq(key_id)),
        )
        .await
        .map_err(|e| AngelaError::from_repo(&e, &Context::new()))
    })
    .await;
    if let Err(e) = stamped {
        tracing::debug!(target: crate::TARGET, code = e.code(), "last_used_at update failed (ignored)");
    }
}

/// Every environment a batch wrote into becomes visible to the dashboard and
/// reconcile's sweep ("created on first event"). Idempotent on
/// `(workspace_id, slug)`; best-effort — the money writes already stand.
async fn register_environments(workspace_id: Uuid, envs: &BTreeSet<String>) {
    for slug in envs {
        let registered = atomic(async {
            Repo::<workspace_environment::Entity>::insert_unscoped_or_existing(
                workspace_environment::ActiveModel {
                    workspace_id: Set(workspace_id),
                    slug: Set(slug.clone()),
                    name: Set(slug.clone()),
                    ..Default::default()
                },
                [
                    workspace_environment::Column::WorkspaceId,
                    workspace_environment::Column::Slug,
                ],
            )
            .await
            .map_err(|e| AngelaError::from_repo(&e, &Context::new()))
        })
        .await;
        if let Err(e) = registered {
            tracing::warn!(target: crate::TARGET, code = "env_register_failed", reason = e.code(), %workspace_id, "environment auto-register failed (ignored)");
        }
    }
}

/// One event: transport dedupe on `raw_events (workspace_id, source,
/// stripe_event_id)`, then the entity write. `Ok(true)` is a dedup hit.
async fn ingest_one(workspace_id: Uuid, environment: &str, e: &Value) -> Result<bool, AngelaError> {
    let base = ctx! { "workspace_id" => workspace_id.to_string(), "environment" => environment };
    let v = validate_event(e, &base)?;
    let mut context = base;
    for (k, val) in [
        ("event_id", e.get("event_id")),
        ("event_type", Some(&Value::String(v.event_type.clone()))),
        ("side", Some(&Value::String(v.side.as_str().to_owned()))),
        ("reference", e.get("reference")),
        ("trace_id", e.get("trace_id")),
    ] {
        if let Some(val) = val.filter(|v| !v.is_null()) {
            context.insert(k.to_owned(), val.clone());
        }
    }

    let marker = raw_event::ActiveModel {
        workspace_id: Set(workspace_id),
        source: Set(v.source.clone()),
        stripe_event_id: Set(v.anchor.clone()),
        event_type: Set(format!("sdk.{}.{}", v.side.as_str(), v.event_type)),
        payload: Set(e.clone()),
        ..Default::default()
    };
    let raw_id = match Repo::<raw_event::Entity>::insert_unscoped_or_existing(
        marker,
        [
            raw_event::Column::WorkspaceId,
            raw_event::Column::Source,
            raw_event::Column::StripeEventId,
        ],
    )
    .await
    .map_err(repo(with(&context, "table", "raw_events")))?
    {
        Insertion::New(row) => row.id,
        Insertion::Existing(_) => return Ok(true),
    };

    let occurred_at = timestamp(
        v.occurred_at
            .as_ref()
            .map(|s| Value::String(s.clone()))
            .as_ref(),
        "occurred_at",
        &context,
    )?
    .unwrap_or_else(now);
    let trace_id = text(e.get("trace_id"));
    let external = || {
        text(e.get("external_id"))
            .or_else(|| text(e.get("reference")))
            .unwrap_or_else(|| "undefined".into())
    };

    match (v.side, v.event_type.as_str()) {
        // Not money movement: the container a charge is expected to arrive in.
        (Side::Processor, "subscription") => {
            let status = text(e.get("status")).unwrap_or_else(|| "active".into());
            let context = with(&with(&context, "table", "subscriptions"), "status", &status);
            Repo::<subscription::Entity>::upsert_unscoped(
                subscription::ActiveModel {
                    workspace_id: Set(workspace_id),
                    environment: Set(environment.to_owned()),
                    source: Set(v.source.clone()),
                    external_id: Set(external()),
                    status: Set(status),
                    interval: Set(text(e.get("interval"))),
                    amount_minor: Set(v.amount_minor),
                    currency: Set(v.currency.clone()),
                    current_period_start: Set(timestamp(
                        e.get("current_period_start"),
                        "current_period_start",
                        &context,
                    )?),
                    current_period_end: Set(timestamp(
                        e.get("current_period_end"),
                        "current_period_end",
                        &context,
                    )?),
                    trace_id: Set(trace_id),
                    occurred_at: Set(occurred_at),
                    raw_event_id: Set(Some(raw_id)),
                    ..Default::default()
                },
                [
                    subscription::Column::WorkspaceId,
                    subscription::Column::Source,
                    subscription::Column::ExternalId,
                    subscription::Column::Environment,
                ],
            )
            .await
            .map_err(repo(context))?;
        }
        // Payouts land in their own table (processor → bank).
        (Side::Processor, "payout") => {
            let status = text(e.get("status"));
            let context = with(&context, "table", "payouts");
            Repo::<payout::Entity>::upsert_unscoped(
                payout::ActiveModel {
                    workspace_id: Set(workspace_id),
                    environment: Set(environment.to_owned()),
                    source: Set(v.source.clone()),
                    external_id: Set(external()),
                    amount_minor: Set(v.amount_minor),
                    currency: Set(v.currency.clone()),
                    status: Set(status),
                    trace_id: Set(trace_id),
                    arrival_at: Set(timestamp(e.get("arrival_at"), "arrival_at", &context)?),
                    occurred_at: Set(occurred_at),
                    raw_event_id: Set(Some(raw_id)),
                    ..Default::default()
                },
                [
                    payout::Column::WorkspaceId,
                    payout::Column::Source,
                    payout::Column::ExternalId,
                    payout::Column::Environment,
                ],
            )
            .await
            .map_err(repo(context))?;
        }
        (Side::Processor, kind) => {
            let status_text = text(e.get("status")).unwrap_or_else(|| "succeeded".into());
            // The context names the rejected value: an unknown status is what
            // made the dispute outage unreadable.
            let context = with(
                &with(&context, "table", "financial_events"),
                "status",
                &status_text,
            );
            let event_type = FinancialEventType::parse(kind)
                .ok_or_else(|| AngelaError::invalid_enum("financial_event_type", kind, &context))?;
            let status = FinancialEventStatus::parse(&status_text).ok_or_else(|| {
                AngelaError::invalid_enum("financial_event_status", &status_text, &context)
            })?;
            let fee_minor = match e
                .get("fee")
                .and_then(|f| f.get("minor"))
                .filter(|m| !m.is_null())
            {
                None => None,
                Some(m) => Some(minor_units(m, "fee_minor", &context)?),
            };
            Repo::<financial_event::Entity>::upsert_unscoped(
                financial_event::ActiveModel {
                    workspace_id: Set(workspace_id),
                    environment: Set(environment.to_owned()),
                    source: Set(v.source.clone()),
                    event_type: Set(event_type),
                    // v1: `reference` is the cross-side match key.
                    external_id: Set(text(e.get("reference")).unwrap_or_else(|| "undefined".into())),
                    // Disputes and refunds point back at the charge they act on.
                    parent_external_id: Set(text(e.get("parent_external_id"))),
                    amount_minor: Set(v.amount_minor),
                    fee_minor: Set(fee_minor),
                    currency: Set(v.currency.clone()),
                    status: Set(status),
                    occurred_at: Set(occurred_at),
                    trace_id: Set(trace_id),
                    payout_id: Set(text(e.get("payout_id"))),
                    subscription_id: Set(text(e.get("subscription_id"))),
                    raw_event_id: Set(Some(raw_id)),
                    ..Default::default()
                },
                [
                    financial_event::Column::WorkspaceId,
                    financial_event::Column::Source,
                    financial_event::Column::EventType,
                    financial_event::Column::ExternalId,
                    financial_event::Column::Environment,
                ],
            )
            .await
            .map_err(repo(context))?;
        }
        (Side::Ledger, kind) => {
            let context = with(&context, "table", "ledger_entries");
            let entry_type = LedgerEntryType::parse(kind)
                .ok_or_else(|| AngelaError::invalid_enum("ledger_entry_type", kind, &context))?;
            Repo::<ledger_entry::Entity>::insert_unscoped(ledger_entry::ActiveModel {
                workspace_id: Set(workspace_id),
                environment: Set(environment.to_owned()),
                external_ref: Set(text(e.get("reference")).unwrap_or_else(|| "undefined".into())),
                entry_type: Set(entry_type),
                amount_minor: Set(v.amount_minor),
                currency: Set(v.currency.clone()),
                occurred_at: Set(occurred_at),
                trace_id: Set(trace_id),
                source_filename: Set(Some("sdk".into())),
                source_row_num: Set(None),
                ..Default::default()
            })
            .await
            .map_err(repo(context))?;
        }
    }
    Ok(false)
}

fn with(context: &Context, key: &str, value: &str) -> Context {
    let mut c = context.clone();
    c.insert(key.to_owned(), Value::String(value.to_owned()));
    c
}

/// A bigint column the caller sent as a number or a numeric string.
fn minor_units(v: &Value, column: &'static str, context: &Context) -> Result<i64, AngelaError> {
    let parsed = match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    };
    parsed.ok_or_else(|| {
        AngelaError::data_rejected(
            "invalid_field_value",
            format!("invalid input syntax for type bigint: \"{v}\""),
        )
        .with_context(context)
        .with("pg_code", "22P02")
        .with("pg_column", column)
    })
}
