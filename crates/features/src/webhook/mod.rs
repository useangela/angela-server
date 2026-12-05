//! Stripe webhooks: verify the signature, durably persist the raw payload,
//! enqueue it for normalization, answer 200 fast. Nothing else.
//!
//! The raw event and the normalize job commit together: the job is pushed
//! inside the request's transaction, so it lands in the outbox and is filed
//! once the transaction commits — no stored-but-never-normalized window.

pub mod signature;

#[cfg(test)]
mod http_tests;

use std::sync::Arc;

use chrono::Utc;
use nest_rs::core::{injectable, input, module};
use nest_rs::http::{
    Header, HeaderName, HeaderValue, RawBody, Response, StatusCode, controller, routes,
};
use nest_rs::queue::Jobs;
use nest_rs::seaorm::{Insertion, Repo};
use sea_orm::ActiveValue::Set;
use serde_json::{Value, json};

use crate::common::config::AngelaConfig;
use crate::common::request_id::{HEADER, request_id_from};
use crate::common::{AngelaError, Context};
use crate::entities::raw_event;
use crate::normalize::{NormalizeCommand, NormalizeModule, NormalizeQueue};

#[input]
#[derive(Debug, Clone)]
pub struct WebhookHeaders {
    #[serde(rename = "stripe-signature")]
    pub signature: Option<String>,
    #[serde(rename = "x-request-id")]
    pub request_id: Option<String>,
}

/// Stripe reads the status, not the body; the id comes back either way so a
/// mishandled webhook can be found from Stripe's dashboard.
fn reply(status: StatusCode, body: &Value, request_id: &str) -> Response {
    let text = match body {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let mut builder = Response::builder()
        .status(status)
        .content_type(HeaderValue::from_static("application/json"));
    if let Ok(id) = HeaderValue::from_str(request_id) {
        builder = builder.header(HeaderName::from_static(HEADER), id);
    }
    builder.body(text)
}

#[injectable]
pub struct WebhookService {
    #[inject]
    config: Arc<AngelaConfig>,
    #[inject]
    jobs: Arc<Jobs>,
}

impl WebhookService {
    /// Status and body for one delivery.
    pub async fn receive(&self, signature: Option<&str>, raw: &[u8]) -> (StatusCode, Value) {
        let started = std::time::Instant::now();
        // 1. Verify the signature, or skip it in local development.
        if !self.config.webhook_skip_signature.is_open() {
            let Some(secret) = &self.config.stripe_webhook_secret else {
                let err = AngelaError::internal(
                    "config_error",
                    "missing required env var: STRIPE_WEBHOOK_SECRET",
                );
                tracing::error!(target: crate::TARGET, code = err.code(), "webhook secret is not configured");
                return (StatusCode::INTERNAL_SERVER_ERROR, json!(err.message()));
            };
            let Some(header) = signature else {
                tracing::warn!(target: crate::TARGET, code = "invalid_signature", "webhook rejected: missing Stripe-Signature header");
                return (
                    StatusCode::BAD_REQUEST,
                    json!("Missing Stripe-Signature header"),
                );
            };
            if let Err(e) =
                signature::verify(raw, header, secret.expose_secret(), Utc::now().timestamp())
            {
                // A bad signature is permanent: 400, never 5xx, or Stripe
                // retries a request that can never succeed.
                tracing::warn!(target: crate::TARGET, code = "invalid_signature", reason = %e, "webhook signature check failed");
                return (
                    StatusCode::BAD_REQUEST,
                    json!(format!("Signature check failed: {e}")),
                );
            }
        }
        let Ok(event) = serde_json::from_slice::<Value>(raw) else {
            tracing::warn!(target: crate::TARGET, code = "invalid_json", bytes = raw.len(), "webhook rejected");
            return (StatusCode::BAD_REQUEST, json!("Invalid JSON body"));
        };
        let id = event
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let kind = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let workspace_id = self.config.workspace_id;
        tracing::info!(target: crate::TARGET, %workspace_id, stripe_event_id = id, event_type = kind, "webhook received");

        // 2. Persist the raw event, idempotently on (workspace_id, source, stripe_event_id).
        let persisted = Repo::<raw_event::Entity>::insert_unscoped_or_existing(
            raw_event::ActiveModel {
                workspace_id: Set(workspace_id),
                source: Set("stripe".into()),
                stripe_event_id: Set(id.clone()),
                event_type: Set(kind.clone()),
                api_version: Set(event
                    .get("api_version")
                    .and_then(Value::as_str)
                    .map(str::to_owned)),
                payload: Set(event.clone()),
                ..Default::default()
            },
            [
                raw_event::Column::WorkspaceId,
                raw_event::Column::Source,
                raw_event::Column::StripeEventId,
            ],
        )
        .await;
        let raw_event_id = match persisted {
            Ok(Insertion::New(row)) => row.id,
            Ok(Insertion::Existing(row)) => {
                tracing::info!(target: crate::TARGET, code = "dedup_hit", raw_event_id = %row.id, "webhook deduped");
                row.id
            }
            Err(e) => {
                // A real database error: 500 so Stripe retries (idempotent).
                let err = AngelaError::from_repo(&e, &Context::new()).with("table", "raw_events");
                tracing::error!(target: crate::TARGET, code = err.code(), err = %err.to_json(), "could not persist raw event");
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    json!(format!("DB error: {}", err.message())),
                );
            }
        };

        // 3. Enqueue for normalization. Stripe's live/test split becomes the
        // environment, so test webhooks never reconcile against live money.
        let livemode = event
            .get("livemode")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let job = NormalizeCommand {
            schema_version: 1,
            kind: "stripe.event.received".into(),
            workspace_id,
            raw_event_id,
            stripe_event_id: id.clone(),
            stripe_event_type: kind,
            received_at: Utc::now().fixed_offset(),
            idempotency_key: id,
            environment: Some(if livemode { "production" } else { "test" }.into()),
        };
        if let Err(e) = self.jobs.push(NormalizeQueue, job).await {
            // Nothing is kept: the raw event rolls back with this 500, and
            // Stripe retries the whole (idempotent) step.
            let reason = nest_rs::core::error_message(&e);
            tracing::error!(target: crate::TARGET, code = "enqueue_failed", %raw_event_id, reason, "enqueue failed");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                json!(format!("Enqueue failed: {reason}")),
            );
        }
        tracing::info!(target: crate::TARGET, %raw_event_id, duration_ms = started.elapsed().as_millis(), "webhook accepted");
        (StatusCode::OK, json!({ "received": true }))
    }
}

#[controller(path = "/webhooks")]
pub struct WebhookController {
    #[inject]
    svc: Arc<WebhookService>,
}

#[routes]
impl WebhookController {
    /// A Stripe event delivery, verified against `<PREFIX>_APP__STRIPE_WEBHOOK_SECRET`.
    #[post("/stripe")]
    #[public]
    async fn stripe(&self, headers: Header<WebhookHeaders>, RawBody(body): RawBody) -> Response {
        let h = headers.into_inner();
        let id = request_id_from(h.request_id.as_deref());
        let (status, body) = self.svc.receive(h.signature.as_deref(), &body).await;
        reply(status, &body, &id)
    }
}

/// The webhook route; the API imports it beside a queue binding.
#[module(imports = [NormalizeModule], providers = [WebhookService, WebhookController])]
pub struct WebhookModule;
