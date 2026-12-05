//! One raw Stripe event → one canonical `financial_events` row, off the
//! `normalize` queue. The upsert on the natural key makes redelivery safe.

pub mod stripe;

#[cfg(test)]
mod service_tests;

use std::sync::Arc;

use anyhow::Result;
use chrono::{DateTime, FixedOffset};
use nest_rs::core::{injectable, module};
use nest_rs::queue::{Queue, processor, queue};
use nest_rs::seaorm::Repo;
use sea_orm::ActiveValue::Set;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::common::AngelaError;
use crate::ctx;
use crate::entities::{financial_event, raw_event};

/// What the webhook enqueues once the raw event is durable (`NormalizeMessageV1`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NormalizeCommand {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub kind: String,
    pub workspace_id: Uuid,
    pub raw_event_id: Uuid,
    pub stripe_event_id: String,
    pub stripe_event_type: String,
    pub received_at: DateTime<FixedOffset>,
    pub idempotency_key: String,
    /// Stripe's live/test split. Messages from before it existed meant "test".
    #[serde(default)]
    pub environment: Option<String>,
}

#[queue(name = "normalize", job = NormalizeCommand)]
pub struct NormalizeQueue;

pub const NORMALIZE_QUEUE: &str = <NormalizeQueue as Queue>::NAME;

#[injectable]
pub struct NormalizeService;

/// Whether a message wrote a row or was skipped as a type nothing reconciles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Normalized {
    Written,
    Skipped,
}

impl NormalizeService {
    pub async fn normalize(&self, msg: &NormalizeCommand) -> Result<Normalized, AngelaError> {
        let context = ctx! {
            "workspace_id" => msg.workspace_id.to_string(),
            "raw_event_id" => msg.raw_event_id.to_string(),
            "stripe_event_id" => msg.stripe_event_id.as_str(),
            "event_type" => msg.stripe_event_type.as_str(),
        };
        let raw = Repo::<raw_event::Entity>::unscoped_by_id(msg.raw_event_id)
            .one()
            .await
            .map_err(|e| AngelaError::from_repo(&e, &context))?
            // Written before the message was sent, so its absence is ours.
            // Retryable: the dead-letter queue bounds the loop.
            .ok_or_else(|| {
                AngelaError::internal(
                    "invariant_violation",
                    format!("raw_events {} not found", msg.raw_event_id),
                )
                .with_context(&context)
                .with("table", "raw_events")
            })?;
        let Some(row) = stripe::normalize_stripe_event(&raw.payload) else {
            // Irrelevant or unmappable type: permanent, acknowledged.
            tracing::info!(target: crate::TARGET, code = "normalize_skip", stripe_event_id = msg.stripe_event_id, event_type = msg.stripe_event_type, "skipped — not a reconciled event type");
            return Ok(Normalized::Skipped);
        };
        let environment = msg.environment.clone().unwrap_or_else(|| "test".to_owned());
        let mut context = context;
        context.insert("table".into(), "financial_events".into());
        context.insert("reference".into(), row.external_id.clone().into());
        context.insert("status".into(), row.status.as_str().into());
        Repo::<financial_event::Entity>::upsert_unscoped(
            financial_event::ActiveModel {
                workspace_id: Set(msg.workspace_id),
                environment: Set(environment),
                source: Set("stripe".into()),
                event_type: Set(row.event_type),
                external_id: Set(row.external_id.clone()),
                parent_external_id: Set(row.parent_external_id),
                amount_minor: Set(row.amount_minor),
                currency: Set(row.currency.clone()),
                status: Set(row.status),
                occurred_at: Set(row.occurred_at),
                raw_event_id: Set(Some(msg.raw_event_id)),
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
        .map_err(|e| AngelaError::from_repo(&e, &context))?;
        tracing::info!(target: crate::TARGET, event_type = row.event_type.as_str(), reference = row.external_id, "normalized");
        Ok(Normalized::Written)
    }
}

#[injectable]
pub struct NormalizeProcessor {
    #[inject]
    svc: Arc<NormalizeService>,
}

#[processor]
impl NormalizeProcessor {
    /// A failure — terminal or not — goes back on the queue: retries then the
    /// dead-letter queue are a visible place to park a money event; acking it
    /// would drop it with nothing left to inspect.
    #[process(queue = NormalizeQueue, retries = 5)]
    async fn normalize(&self, job: NormalizeCommand) -> Result<()> {
        self.svc.normalize(&job).await.map_err(|e| {
            tracing::error!(target: crate::TARGET, code = e.code(), retryable = e.retryable(), err = %e.to_json(), "record failed — returning to queue");
            anyhow::Error::new(e)
        })?;
        Ok(())
    }
}

/// The service, for the webhook (which only pushes) and the processor.
#[module(providers = [NormalizeService])]
pub struct NormalizeModule;

/// The worker's consumer of the normalize queue.
#[module(imports = [NormalizeModule], providers = [NormalizeProcessor])]
pub struct NormalizeQueueModule;
