//! The normalize job: its wire shape, and [`NormalizeService`] against
//! Postgres — each Stripe object the normalizer maps, the ones it skips,
//! redelivery, and the live/test split. Each test owns a fresh workspace;
//! the database tests skip without one.

use chrono::{DateTime, FixedOffset, Utc};
use nest_rs::core::module;
use nest_rs::seaorm::{SeaOrmConfig, SeaOrmDatabaseModule};
use nest_rs::testing::TestApp;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder, Set,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{NormalizeCommand, NormalizeModule, NormalizeService, Normalized};
use crate::common::config::AngelaConfig;
use crate::entities::{
    FinancialEventStatus as Status, FinancialEventType as Kind, financial_event, raw_event,
};
use crate::testkit;

// ------------------------------------------------------------ the wire shape

/// What a mapped row says: type, id, parent, amount, currency, status, time.
type RowShape = (
    Kind,
    String,
    Option<String>,
    i64,
    String,
    Status,
    DateTime<FixedOffset>,
);

#[test]
fn the_command_reads_the_typescript_message_and_writes_it_back_unchanged() {
    let wire = json!({
        "schema_version": 1, "type": "stripe.event.received",
        "workspace_id": "00000000-0000-0000-0000-000000000001",
        "raw_event_id": "5f0c1a6e-1d2b-4c3d-8e9f-0a1b2c3d4e5f",
        "stripe_event_id": "evt_1", "stripe_event_type": "charge.succeeded",
        "received_at": "2026-07-12T10:00:00.123+00:00",
        "idempotency_key": "evt_1", "environment": "production",
    });
    let cmd: NormalizeCommand = serde_json::from_value(wire.clone()).expect("reads");
    assert_eq!(cmd.kind, "stripe.event.received");
    assert_eq!(cmd.environment.as_deref(), Some("production"));
    assert_eq!(
        cmd.received_at.to_rfc3339(),
        "2026-07-12T10:00:00.123+00:00"
    );
    let back = serde_json::to_value(&cmd).expect("writes");
    assert_eq!(
        back["type"], "stripe.event.received",
        "`kind` travels as `type`"
    );
    assert_eq!(
        serde_json::from_value::<NormalizeCommand>(back)
            .map(|c| c.raw_event_id)
            .ok(),
        Some(cmd.raw_event_id)
    );
}

#[test]
fn a_message_from_before_the_environment_existed_reads_as_none() {
    let cmd: NormalizeCommand = serde_json::from_value(json!({
        "schema_version": 1, "type": "stripe.event.received",
        "workspace_id": Uuid::nil(), "raw_event_id": Uuid::nil(),
        "stripe_event_id": "evt_1", "stripe_event_type": "charge.succeeded",
        "received_at": "2026-07-12T10:00:00Z", "idempotency_key": "evt_1",
    }))
    .expect("reads");
    assert_eq!(cmd.environment, None);
}

#[test]
fn a_message_missing_its_raw_event_is_refused_at_decode() {
    let refused = serde_json::from_value::<NormalizeCommand>(json!({
        "schema_version": 1, "type": "stripe.event.received",
        "workspace_id": Uuid::nil(), "stripe_event_id": "evt_1",
        "stripe_event_type": "x", "received_at": "2026-07-12T10:00:00Z",
        "idempotency_key": "evt_1",
    }));
    assert!(refused.is_err());
}

// ---------------------------------------------------------------- the service

#[module(imports = [SeaOrmDatabaseModule, NormalizeModule])]
struct Harness;

struct World {
    db: DatabaseConnection,
    app: TestApp,
    ws: Uuid,
}

async fn world() -> Option<World> {
    let db = testkit::database().await?;
    let ws = testkit::seed_workspace(&db).await;
    let app = TestApp::builder()
        .module::<Harness>()
        .provide(db.clone())
        .provide(SeaOrmConfig::default())
        .provide(AngelaConfig::default())
        .build()
        .await
        .expect("the harness boots");
    Some(World { db, app, ws })
}

fn event(kind: &str, object: Value) -> Value {
    json!({
        "id": format!("evt_{}", Uuid::new_v4().simple()), "object": "event",
        "type": kind, "livemode": false, "data": {"object": object},
    })
}

impl World {
    /// The raw event as the webhook stores it.
    async fn store(&self, payload: &Value) -> Uuid {
        let id = Uuid::new_v4();
        raw_event::ActiveModel {
            id: Set(id),
            workspace_id: Set(self.ws),
            source: Set("stripe".into()),
            stripe_event_id: Set(payload["id"].as_str().unwrap_or_default().to_owned()),
            event_type: Set(payload["type"].as_str().unwrap_or_default().to_owned()),
            payload: Set(payload.clone()),
            ..Default::default()
        }
        .insert(&self.db)
        .await
        .expect("raw event stored");
        id
    }

    fn command(&self, raw_event_id: Uuid, payload: &Value, env: Option<&str>) -> NormalizeCommand {
        NormalizeCommand {
            schema_version: 1,
            kind: "stripe.event.received".into(),
            workspace_id: self.ws,
            raw_event_id,
            stripe_event_id: payload["id"].as_str().unwrap_or_default().to_owned(),
            stripe_event_type: payload["type"].as_str().unwrap_or_default().to_owned(),
            received_at: Utc::now().fixed_offset(),
            idempotency_key: payload["id"].as_str().unwrap_or_default().to_owned(),
            environment: env.map(str::to_owned),
        }
    }

    async fn normalize(
        &self,
        cmd: &NormalizeCommand,
    ) -> Result<Normalized, crate::common::AngelaError> {
        let svc = self
            .app
            .container()
            .get::<NormalizeService>()
            .expect("provided");
        self.app.system_unit(|| svc.normalize(cmd)).await
    }

    /// Store `payload` and normalize it under `env`.
    async fn receive(&self, payload: &Value, env: Option<&str>) -> Normalized {
        let raw = self.store(payload).await;
        self.normalize(&self.command(raw, payload, env))
            .await
            .expect("normalized")
    }

    async fn rows(&self) -> Vec<financial_event::Model> {
        financial_event::Entity::find()
            .filter(financial_event::Column::WorkspaceId.eq(self.ws))
            .order_by_asc(financial_event::Column::ExternalId)
            .order_by_asc(financial_event::Column::Environment)
            .all(&self.db)
            .await
            .expect("read")
    }

    async fn done(self) {
        testkit::purge(&self.db, self.ws).await;
        self.app.close().await;
    }
}

fn at(unix: i64) -> DateTime<FixedOffset> {
    DateTime::<Utc>::from_timestamp(unix, 0)
        .unwrap_or_default()
        .fixed_offset()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_object_the_normalizer_maps_is_written_as_its_canonical_row() {
    let Some(w) = world().await else { return };
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/stripe-charge-succeeded.json"
    ))
    .expect("the fixture is JSON");
    let cases = [
        fixture,
        event(
            "payment_intent.succeeded",
            json!({"object": "payment_intent", "id": "pi_1", "latest_charge": "ch_pi",
                   "amount": 5000, "amount_received": 4500, "currency": "EUR",
                   "status": "succeeded", "created": 1_720_000_000}),
        ),
        event(
            "charge.failed",
            json!({"object": "charge", "id": "ch_failed", "amount": 990, "currency": "usd",
                   "status": "failed", "created": 1_720_000_100}),
        ),
        event(
            "refund.created",
            json!({"object": "refund", "id": "re_1", "charge": "ch_test_1", "amount": 700,
                   "currency": "usd", "status": "pending", "created": 1_720_000_200}),
        ),
    ];
    for payload in &cases {
        assert_eq!(w.receive(payload, Some("test")).await, Normalized::Written);
    }
    let got: Vec<RowShape> = w
        .rows()
        .await
        .into_iter()
        .map(|r| {
            (
                r.event_type,
                r.external_id,
                r.parent_external_id,
                r.amount_minor,
                r.currency,
                r.status,
                r.occurred_at,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (
                Kind::Payment,
                "ch_failed".into(),
                None,
                990,
                "usd".into(),
                Status::Failed,
                at(1_720_000_100)
            ),
            (
                Kind::Payment,
                "ch_pi".into(),
                None,
                4500,
                "eur".into(),
                Status::Succeeded,
                at(1_720_000_000)
            ),
            (
                Kind::Payment,
                "ch_test_1".into(),
                None,
                2000,
                "usd".into(),
                Status::Succeeded,
                at(1_720_742_400)
            ),
            (
                Kind::Refund,
                "re_1".into(),
                Some("ch_test_1".into()),
                700,
                "usd".into(),
                Status::Pending,
                at(1_720_000_200)
            ),
        ]
    );
    let rows = w.rows().await;
    assert!(
        rows.iter()
            .all(|r| r.source == "stripe" && r.raw_event_id.is_some())
    );
    assert!(rows.iter().all(|r| r.reconciled_at.is_none()));
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn types_nothing_reconciles_yet_are_skipped_and_write_nothing() {
    let Some(w) = world().await else { return };
    for payload in [
        event(
            "customer.created",
            json!({"object": "customer", "id": "cus_1"}),
        ),
        event(
            "charge.dispute.created",
            json!({"object": "dispute", "id": "dp_1", "charge": "ch_1", "amount": 100,
                   "currency": "usd", "status": "needs_response"}),
        ),
        event(
            "payout.paid",
            json!({"object": "payout", "id": "po_1", "amount": 100, "currency": "usd"}),
        ),
        event(
            "invoice.paid",
            json!({"object": "invoice", "id": "in_1", "amount_paid": 100, "currency": "usd"}),
        ),
        event(
            "customer.subscription.updated",
            json!({"object": "subscription", "id": "sub_1", "status": "active"}),
        ),
        json!({"id": "evt_nodata", "type": "ping"}),
        json!({"id": "evt_scalar", "type": "x", "data": {"object": "charge"}}),
    ] {
        assert_eq!(
            w.receive(&payload, Some("test")).await,
            Normalized::Skipped,
            "{payload}"
        );
    }
    assert!(w.rows().await.is_empty());
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_redelivered_message_rewrites_the_one_row() {
    let Some(w) = world().await else { return };
    let payload = event(
        "charge.succeeded",
        json!({"object": "charge", "id": "ch_1", "amount": 2000, "currency": "usd",
               "status": "succeeded", "created": 1_720_000_000}),
    );
    let raw = w.store(&payload).await;
    let cmd = w.command(raw, &payload, Some("test"));
    assert_eq!(w.normalize(&cmd).await.ok(), Some(Normalized::Written));
    let first = w.rows().await;
    assert_eq!(w.normalize(&cmd).await.ok(), Some(Normalized::Written));
    let second = w.rows().await;
    assert_eq!(second.len(), 1);
    assert_eq!(
        first[0].id, second[0].id,
        "the upsert lands on the first row"
    );
    assert_eq!(second[0].amount_minor, 2000);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_later_event_for_the_same_charge_moves_its_status_and_a_refund_links_back() {
    let Some(w) = world().await else { return };
    let charge = |kind: &str, refunded: i64| {
        event(
            kind,
            json!({"object": "charge", "id": "ch_9", "amount": 3000, "currency": "usd",
                   "status": "succeeded", "amount_refunded": refunded,
                   "refunded": refunded == 3000, "created": 1_720_000_000}),
        )
    };
    w.receive(&charge("charge.succeeded", 0), Some("test"))
        .await;
    w.receive(&charge("charge.refunded", 1000), Some("test"))
        .await;
    let partially = w.rows().await;
    assert_eq!(partially.len(), 1);
    assert_eq!(partially[0].status, Status::PartiallyRefunded);
    let last = charge("charge.refunded", 3000);
    let last_raw = w.store(&last).await;
    w.normalize(&w.command(last_raw, &last, Some("test")))
        .await
        .expect("normalized");
    w.receive(
        &event(
            "refund.created",
            json!({"object": "refund", "id": "re_9", "payment_intent": "pi_9", "amount": 3000,
                   "currency": "usd", "status": "succeeded", "created": 1_720_000_500}),
        ),
        Some("test"),
    )
    .await;
    let rows = w.rows().await;
    assert_eq!(rows.len(), 2);
    let payment = rows.iter().find(|r| r.event_type == Kind::Payment);
    assert_eq!(payment.map(|p| p.status), Some(Status::Refunded));
    assert_eq!(
        payment.and_then(|p| p.raw_event_id),
        Some(last_raw),
        "the row points at the event that last wrote it"
    );
    let refund = rows.iter().find(|r| r.event_type == Kind::Refund);
    assert_eq!(
        refund.and_then(|r| r.parent_external_id.as_deref()),
        Some("pi_9"),
        "with no charge, a refund links to its payment intent"
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_environment_comes_from_the_message_and_keeps_live_and_test_apart() {
    let Some(w) = world().await else { return };
    let payload = event(
        "charge.succeeded",
        json!({"object": "charge", "id": "ch_1", "amount": 100, "currency": "usd",
               "status": "succeeded", "created": 1}),
    );
    let raw = w.store(&payload).await;
    for env in [Some("production"), Some("test"), None] {
        w.normalize(&w.command(raw, &payload, env))
            .await
            .expect("normalized");
    }
    let envs: Vec<String> = w.rows().await.into_iter().map(|r| r.environment).collect();
    assert_eq!(
        envs,
        ["production", "test"],
        "no environment ⇒ test, the same row"
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_whose_raw_event_is_gone_is_a_retryable_invariant_violation() {
    let Some(w) = world().await else { return };
    let payload = event(
        "charge.succeeded",
        json!({"object": "charge", "id": "ch_1"}),
    );
    let cmd = w.command(Uuid::new_v4(), &payload, Some("test"));
    let err = w.normalize(&cmd).await.expect_err("nothing to normalize");
    assert_eq!(err.code(), "invariant_violation");
    assert!(err.retryable(), "the dead-letter queue bounds the loop");
    assert_eq!(err.context()["table"], "raw_events");
    assert_eq!(
        err.context()["stripe_event_id"],
        cmd.stripe_event_id.as_str()
    );
    assert!(w.rows().await.is_empty());
    w.done().await;
}
