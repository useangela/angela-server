//! `POST /webhooks/stripe` over the api's real stack against Postgres: what
//! Stripe sees (it reads the status alone, and retries a 5xx), what is
//! committed, and the normalize job the request leaves in the outbox inside
//! its own transaction. Each test owns a fresh workspace and fresh event ids;
//! without a database they skip.

use std::sync::Arc;

use chrono::Utc;
use nest_rs::config::Surface;
use nest_rs::core::Secret;
use nest_rs::http::StatusCode;
use nest_rs::testing::TestApp;
use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter};
use serde_json::{Value, json};
use uuid::Uuid;

use super::WebhookService;
use super::signature::{TOLERANCE_SECS, sign};
use crate::common::config::AngelaConfig;
use crate::entities::{FinancialEventStatus, financial_event, raw_event};
use crate::normalize::{NormalizeCommand, NormalizeService, Normalized};
use crate::testkit::{self, Answer, RecordingProducer};

const SECRET: &str = "whsec_angela_test";

struct World {
    db: DatabaseConnection,
    app: TestApp,
    ws: Uuid,
    producer: Arc<RecordingProducer>,
    /// The event ids this test sent, for the outbox cleanup.
    sent: Vec<String>,
}

/// Production posture: signatures checked against [`SECRET`].
fn signed() -> AngelaConfig {
    AngelaConfig {
        stripe_webhook_secret: Some(Secret::from(SECRET)),
        webhook_skip_signature: Surface::Closed,
        ..AngelaConfig::default()
    }
}

async fn world(config: AngelaConfig) -> Option<World> {
    world_on(config, RecordingProducer::default(), true).await
}

async fn world_on(
    config: AngelaConfig,
    producer: RecordingProducer,
    seed_workspace: bool,
) -> Option<World> {
    let db = testkit::database().await?;
    let ws = if seed_workspace {
        testkit::seed_workspace(&db).await
    } else {
        Uuid::new_v4()
    };
    let producer = Arc::new(producer);
    let app = testkit::api_app(
        &db,
        AngelaConfig {
            workspace_id: ws,
            ..config
        },
        &producer,
    )
    .await;
    Some(World {
        db,
        app,
        ws,
        producer,
        sent: Vec::new(),
    })
}

fn event_id() -> String {
    format!("evt_{}", Uuid::new_v4().simple())
}

fn charge_event(id: &str, livemode: bool) -> Value {
    json!({
        "id": id, "object": "event", "type": "charge.succeeded",
        "api_version": "2024-06-20", "livemode": livemode,
        "data": {"object": {
            "object": "charge", "id": format!("ch_{id}"), "amount": 2000,
            "currency": "usd", "status": "succeeded", "created": 1_720_742_400,
        }},
    })
}

impl World {
    async fn deliver(&mut self, body: &[u8], signature: Option<&str>) -> Answer {
        self.deliver_with(body, signature, None).await
    }

    async fn deliver_with(
        &mut self,
        body: &[u8],
        signature: Option<&str>,
        request_id: Option<&str>,
    ) -> Answer {
        if let Some(id) = serde_json::from_slice::<Value>(body)
            .ok()
            .and_then(|v| v["id"].as_str().map(str::to_owned))
        {
            self.sent.push(id);
        }
        let mut req = self
            .app
            .http()
            .post("/webhooks/stripe")
            .content_type("application/json")
            .body(body.to_vec());
        if let Some(s) = signature {
            req = req.header("stripe-signature", s);
        }
        if let Some(id) = request_id {
            req = req.header("x-request-id", id);
        }
        testkit::answer(req.send().await).await
    }

    /// Signed now, as Stripe signs a delivery.
    async fn deliver_signed(&mut self, event: &Value) -> Answer {
        let body = event.to_string();
        let header = sign(body.as_bytes(), SECRET, Utc::now().timestamp());
        self.deliver(body.as_bytes(), Some(&header)).await
    }

    async fn raw_events(&self) -> Vec<raw_event::Model> {
        raw_event::Entity::find()
            .filter(raw_event::Column::WorkspaceId.eq(self.ws))
            .all(&self.db)
            .await
            .expect("raw events read")
    }

    async fn done(self) {
        for id in &self.sent {
            testkit::purge_outbox(&self.db, id).await;
        }
        testkit::purge(&self.db, self.ws).await;
        self.app.close().await;
    }
}

/// A refusal: the status Stripe acts on, and the reason as plain text.
fn assert_refused(a: &Answer, status: u16, says: &str) {
    assert_eq!(a.status, status, "{}", a.text);
    assert!(a.text.contains(says), "{:?} does not say {says:?}", a.text);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signed_delivery_is_stored_and_its_normalize_job_committed_with_it() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let id = event_id();
    let a = w.deliver_signed(&charge_event(&id, false)).await;
    assert_eq!(a.status, 200, "{}", a.text);
    assert_eq!(a.body, json!({"received": true}));

    let raw = w.raw_events().await;
    assert_eq!(raw.len(), 1);
    assert_eq!(raw[0].stripe_event_id, id);
    assert_eq!(raw[0].source, "stripe");
    assert_eq!(raw[0].event_type, "charge.succeeded");
    assert_eq!(raw[0].api_version.as_deref(), Some("2024-06-20"));
    assert_eq!(raw[0].payload, charge_event(&id, false));

    // Inside the request's transaction the push is an outbox record, not a
    // call to the queue: it is filed only once the raw event committed.
    assert!(
        w.producer.jobs().is_empty(),
        "the backend is never called in-request"
    );
    let jobs = testkit::outbox_jobs(&w.db, &id).await;
    assert_eq!(jobs.len(), 1, "{jobs:?}");
    assert_eq!(jobs[0]["__queue"], "normalize");
    let job = &jobs[0]["payload"];
    assert_eq!(job["type"], "stripe.event.received");
    assert_eq!(job["schema_version"], 1);
    assert_eq!(job["workspace_id"], w.ws.to_string());
    assert_eq!(job["raw_event_id"], raw[0].id.to_string());
    assert_eq!(job["stripe_event_id"], id.as_str());
    assert_eq!(job["stripe_event_type"], "charge.succeeded");
    assert_eq!(job["idempotency_key"], id.as_str());
    assert_eq!(job["environment"], "test", "livemode false ⇒ test");
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_committed_job_normalizes_the_stored_event_end_to_end() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let id = event_id();
    assert_eq!(w.deliver_signed(&charge_event(&id, true)).await.status, 200);
    let jobs = testkit::outbox_jobs(&w.db, &id).await;
    let command: NormalizeCommand =
        serde_json::from_value(jobs[0]["payload"].clone()).expect("the job is a NormalizeCommand");
    assert_eq!(
        command.environment.as_deref(),
        Some("production"),
        "livemode ⇒ production"
    );

    let svc = w
        .app
        .container()
        .get::<NormalizeService>()
        .expect("the webhook module brings the normalizer");
    let outcome = w
        .app
        .system_unit(|| svc.normalize(&command))
        .await
        .expect("normalized");
    assert_eq!(outcome, Normalized::Written);
    let rows = financial_event::Entity::find()
        .filter(financial_event::Column::WorkspaceId.eq(w.ws))
        .all(&w.db)
        .await
        .expect("read");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].external_id, format!("ch_{id}"));
    assert_eq!(rows[0].environment, "production");
    assert_eq!(rows[0].status, FinancialEventStatus::Succeeded);
    assert_eq!(rows[0].raw_event_id, Some(command.raw_event_id));
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_redelivered_event_is_200_stored_once_and_reenqueued_against_the_same_row() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let id = event_id();
    let event = charge_event(&id, false);
    assert_eq!(w.deliver_signed(&event).await.status, 200);
    let again = w.deliver_signed(&event).await;
    assert_eq!(
        again.status, 200,
        "a duplicate is acknowledged, never an error"
    );
    let raw = w.raw_events().await;
    assert_eq!(raw.len(), 1);
    // Normalizing is an upsert, so the second job is harmless; both name the
    // one stored row.
    let jobs = testkit::outbox_jobs(&w.db, &id).await;
    assert_eq!(jobs.len(), 2);
    assert!(
        jobs.iter()
            .all(|j| j["payload"]["raw_event_id"] == raw[0].id.to_string())
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_forged_or_tampered_signature_is_a_400_and_nothing_is_kept() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let id = event_id();
    let body = charge_event(&id, false).to_string();
    let now = Utc::now().timestamp();

    let forged = sign(body.as_bytes(), "whsec_someone_else", now);
    let a = w.deliver(body.as_bytes(), Some(&forged)).await;
    assert_refused(&a, 400, "No signatures found matching");

    let honest = sign(body.as_bytes(), SECRET, now);
    let tampered = body.replace("2000", "200000");
    let a = w.deliver(tampered.as_bytes(), Some(&honest)).await;
    assert_refused(&a, 400, "No signatures found matching");

    let a = w.deliver(body.as_bytes(), Some("v1=deadbeef")).await;
    assert_refused(&a, 400, "Unable to extract timestamp");

    assert!(w.raw_events().await.is_empty());
    assert!(testkit::outbox_jobs(&w.db, &id).await.is_empty());
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signature_outside_the_tolerance_is_a_400_either_side_of_now() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let id = event_id();
    let body = charge_event(&id, false).to_string();
    let now = Utc::now().timestamp();
    for at in [now - TOLERANCE_SECS - 30, now + TOLERANCE_SECS + 30] {
        let header = sign(body.as_bytes(), SECRET, at);
        let a = w.deliver(body.as_bytes(), Some(&header)).await;
        assert_refused(&a, 400, "Timestamp outside the tolerance zone");
    }
    // Inside it, a delivery a little old is fine.
    let header = sign(body.as_bytes(), SECRET, now - TOLERANCE_SECS + 30);
    assert_eq!(w.deliver(body.as_bytes(), Some(&header)).await.status, 200);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_delivery_without_a_signature_header_is_a_400() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let id = event_id();
    let a = w
        .deliver(charge_event(&id, false).to_string().as_bytes(), None)
        .await;
    assert_refused(&a, 400, "Missing Stripe-Signature header");
    assert!(w.raw_events().await.is_empty());
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deployment_with_no_secret_answers_500_so_stripe_keeps_the_event() {
    let config = AngelaConfig {
        stripe_webhook_secret: None,
        webhook_skip_signature: Surface::Closed,
        ..AngelaConfig::default()
    };
    let Some(mut w) = world(config).await else {
        return;
    };
    let id = event_id();
    let body = charge_event(&id, false).to_string();
    let header = sign(body.as_bytes(), SECRET, Utc::now().timestamp());
    let a = w.deliver(body.as_bytes(), Some(&header)).await;
    assert_refused(&a, 500, "STRIPE_WEBHOOK_SECRET");
    assert!(w.raw_events().await.is_empty());
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn development_may_skip_the_signature_entirely() {
    let config = AngelaConfig {
        stripe_webhook_secret: None,
        webhook_skip_signature: Surface::Open,
        ..AngelaConfig::default()
    };
    let Some(mut w) = world(config).await else {
        return;
    };
    let id = event_id();
    let a = w
        .deliver(
            charge_event(&id, false).to_string().as_bytes(),
            Some("garbage"),
        )
        .await;
    assert_eq!(a.status, 200, "{}", a.text);
    assert_eq!(w.raw_events().await.len(), 1);
    assert_eq!(testkit::outbox_jobs(&w.db, &id).await.len(), 1);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_signed_body_that_is_not_json_is_a_400() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let body = b"id=evt_1&type=charge.succeeded";
    let header = sign(body, SECRET, Utc::now().timestamp());
    let a = w.deliver(body, Some(&header)).await;
    assert_refused(&a, 400, "Invalid JSON body");
    assert!(w.raw_events().await.is_empty());
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_database_failure_is_a_500_so_stripe_retries_and_no_job_escapes_the_rollback() {
    // The configured workspace does not exist: the raw event's insert fails.
    let Some(mut w) = world_on(signed(), RecordingProducer::default(), false).await else {
        return;
    };
    let id = event_id();
    let a = w.deliver_signed(&charge_event(&id, false)).await;
    assert_refused(&a, 500, "DB error");
    assert!(testkit::outbox_jobs(&w.db, &id).await.is_empty());
    assert!(w.producer.jobs().is_empty());
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_webhook_echoes_or_mints_the_request_id_on_every_answer() {
    let Some(mut w) = world(signed()).await else {
        return;
    };
    let id = event_id();
    let body = charge_event(&id, false).to_string();
    let refused = w
        .deliver_with(body.as_bytes(), None, Some("stripe-delivery-1"))
        .await;
    assert_eq!(refused.status, 400);
    assert_eq!(refused.request_id.as_deref(), Some("stripe-delivery-1"));
    let header = sign(body.as_bytes(), SECRET, Utc::now().timestamp());
    let accepted = w.deliver(body.as_bytes(), Some(&header)).await;
    assert_eq!(accepted.status, 200);
    assert!(accepted.request_id.is_some_and(|r| r.len() == 32));
    w.done().await;
}

/// Off any request's transaction (the pool), the push reaches the queue at
/// once; when the queue refuses it, Stripe is told to retry.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn on_the_pool_a_refused_enqueue_is_a_500_and_a_working_queue_gets_the_job() {
    for (producer, expected) in [
        (
            RecordingProducer::refusing(),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
        (RecordingProducer::default(), StatusCode::OK),
    ] {
        let Some(w) = world_on(signed(), producer, true).await else {
            return;
        };
        let id = event_id();
        let body = charge_event(&id, false).to_string();
        let header = sign(body.as_bytes(), SECRET, Utc::now().timestamp());
        let svc = w.app.container().get::<WebhookService>().expect("provided");
        let binding = w
            .app
            .container()
            .get_dyn::<dyn nest_rs::database::UnitOfWork>()
            .expect("a unit of work is bound");
        let (status, reply) = nest_rs::database::run_unit(
            Some(&binding),
            nest_rs::database::UnitSpec::new(
                POOL_UNIT,
                nest_rs::database::ExecutorScope::Job,
                nest_rs::database::TransactionPolicy::Pool,
            ),
            async { Ok::<_, ()>(svc.receive(Some(&header), body.as_bytes()).await) },
            Result::is_ok,
            |unhonoured| panic!("the unit could not be honoured: {unhonoured}"),
        )
        .await
        .expect("the unit ran");
        assert_eq!(status, expected, "{reply}");
        if status == StatusCode::OK {
            let jobs = w.producer.jobs();
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0].0, "normalize");
            assert_eq!(jobs[0].1["payload"]["stripe_event_id"], id.as_str());
        } else {
            assert!(
                reply
                    .as_str()
                    .is_some_and(|r| r.starts_with("Enqueue failed")),
                "{reply}"
            );
            assert_eq!(
                w.raw_events().await.len(),
                1,
                "on the pool the raw event stands"
            );
        }
        w.done().await;
    }
}

const POOL_UNIT: nest_rs::core::operation_log::Unit =
    nest_rs::core::unit!("features.webhook_test", target: "features", kind: Internal);
