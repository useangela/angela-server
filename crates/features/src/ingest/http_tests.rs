//! The SDK endpoints driven over HTTP through the api's real stack (edge,
//! router, the request's unit of work, the handlers) against Postgres: what
//! an SDK sees — statuses, bodies, `x-request-id` — and what is committed
//! behind them. Each test owns a fresh workspace; without a database they
//! skip.

use std::sync::Arc;

use nest_rs::testing::TestApp;
use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::common::config::AngelaConfig;
use crate::common::keys::KeyKind;
use crate::entities::{
    FinancialEventStatus, FinancialEventType, LedgerEntryType, api_key, client_event, deploy,
    financial_event, ledger_entry, payout, raw_event, subscription, workspace_environment,
};
use crate::testkit::{self, Answer, RecordingProducer};

/// One test's world: a workspace, a secret and a publishable key, the app.
struct World {
    db: DatabaseConnection,
    app: TestApp,
    ws: Uuid,
    secret: String,
    publishable: String,
}

async fn world() -> Option<World> {
    world_with_key_env(None).await
}

/// A world whose keys carry `env_slug` as their default environment.
async fn world_with_key_env(env_slug: Option<&str>) -> Option<World> {
    let db = testkit::database().await?;
    let ws = testkit::seed_workspace(&db).await;
    let secret = testkit::seed_key(&db, ws, KeyKind::Secret, env_slug, "active").await;
    let publishable = testkit::seed_key(&db, ws, KeyKind::Publishable, env_slug, "active").await;
    let app = testkit::api_app(
        &db,
        AngelaConfig {
            workspace_id: ws,
            ..AngelaConfig::default()
        },
        &Arc::new(RecordingProducer::default()),
    )
    .await;
    Some(World {
        db,
        app,
        ws,
        secret,
        publishable,
    })
}

impl World {
    async fn post(
        &self,
        path: &str,
        authorization: Option<&str>,
        body: impl Into<Vec<u8>>,
    ) -> Answer {
        self.post_with(path, authorization, None, body).await
    }

    async fn post_with(
        &self,
        path: &str,
        authorization: Option<&str>,
        request_id: Option<&str>,
        body: impl Into<Vec<u8>>,
    ) -> Answer {
        let mut req = self
            .app
            .http()
            .post(path)
            .content_type("application/json")
            .body(body.into());
        if let Some(a) = authorization {
            req = req.header("authorization", a);
        }
        if let Some(id) = request_id {
            req = req.header("x-request-id", id);
        }
        testkit::answer(req.send().await).await
    }

    async fn events(&self, events: &[Value]) -> Answer {
        self.post(
            "/v1/events",
            Some(&format!("Bearer {}", self.secret)),
            batch(events),
        )
        .await
    }

    async fn financial_events(&self) -> Vec<financial_event::Model> {
        financial_event::Entity::find()
            .filter(financial_event::Column::WorkspaceId.eq(self.ws))
            .order_by_asc(financial_event::Column::ExternalId)
            .all(&self.db)
            .await
            .expect("financial events read")
    }

    async fn count(&self, table: &str) -> i64 {
        testkit::count(&self.db, table, self.ws).await
    }

    async fn done(self) {
        testkit::purge(&self.db, self.ws).await;
        self.app.close().await;
    }
}

fn batch(events: &[Value]) -> Vec<u8> {
    json!({ "events": events }).to_string().into_bytes()
}

fn payment(event_id: &str, reference: &str, minor: i64) -> Value {
    json!({
        "side": "processor", "event_type": "payment", "reference": reference,
        "amount": {"minor": minor, "currency": "USD"}, "event_id": event_id,
        "occurred_at": "2026-07-01T10:00:00Z",
    })
}

/// The error body every refusal carries: exactly these four keys.
fn assert_error_body(a: &Answer, status: u16, code: &str) {
    assert_eq!(a.status, status, "{}", a.text);
    assert_eq!(
        testkit::keys(&a.body),
        ["code", "error", "request_id", "retryable"],
        "{}",
        a.text
    );
    assert_eq!(a.body["code"], code, "{}", a.text);
    assert_eq!(a.body["retryable"], json!(status >= 500), "{}", a.text);
    assert!(
        a.body["error"].as_str().is_some_and(|e| !e.is_empty()),
        "{}",
        a.text
    );
    assert_eq!(
        a.body["request_id"].as_str(),
        a.request_id.as_deref(),
        "the body names the id the header carries"
    );
}

// ---------------------------------------------------------------- /v1/events

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_clean_batch_is_200_and_every_event_is_written() {
    let Some(w) = world().await else { return };
    let a = w
        .events(&[
            payment("evt_1", "ch_1", 2000),
            payment("evt_2", "ch_2", 150),
        ])
        .await;
    assert_eq!(a.status, 200, "{}", a.text);
    assert_eq!(
        (a.body["accepted"].clone(), a.body["rejected"].clone()),
        (json!(2), json!(0))
    );
    assert_eq!(
        a.body["results"],
        json!([
            {"event_id": "evt_1", "status": "accepted", "dedup": false},
            {"event_id": "evt_2", "status": "accepted", "dedup": false},
        ])
    );
    let rows = w.financial_events().await;
    assert_eq!(rows.len(), 2);
    let ch1 = &rows[0];
    assert_eq!(ch1.external_id, "ch_1");
    assert_eq!(ch1.amount_minor, 2000);
    assert_eq!(ch1.currency, "usd", "currency is stored lowercased");
    assert_eq!(ch1.event_type, FinancialEventType::Payment);
    assert_eq!(
        ch1.status,
        FinancialEventStatus::Succeeded,
        "status defaults to succeeded"
    );
    assert_eq!(
        ch1.source, "custom",
        "a processor event names no source ⇒ custom"
    );
    assert_eq!(
        ch1.environment, "production",
        "no tag and no key default ⇒ production"
    );
    assert_eq!(ch1.occurred_at.to_rfc3339(), "2026-07-01T10:00:00+00:00");
    let raw = raw_event::Entity::find()
        .filter(raw_event::Column::WorkspaceId.eq(w.ws))
        .all(&w.db)
        .await
        .expect("raw events read");
    assert_eq!(raw.len(), 2);
    assert!(raw.iter().all(|r| r.event_type == "sdk.processor.payment"));
    assert!(
        ch1.raw_event_id
            .is_some_and(|id| raw.iter().any(|r| r.id == id))
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_replayed_batch_is_200_with_every_event_a_dedup_hit_and_nothing_written_twice() {
    let Some(w) = world().await else { return };
    let events = [
        payment("evt_1", "ch_1", 2000),
        payment("evt_2", "ch_2", 150),
    ];
    assert_eq!(w.events(&events).await.status, 200);
    let again = w.events(&events).await;
    assert_eq!(again.status, 200, "{}", again.text);
    assert_eq!(again.body["accepted"], 2);
    assert!(
        again.body["results"].as_array().is_some_and(|r| r
            .iter()
            .all(|e| e["dedup"] == true && e["status"] == "accepted")),
        "{}",
        again.text
    );
    assert_eq!(w.count("financial_events").await, 2);
    assert_eq!(w.count("raw_events").await, 2);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_partly_bad_batch_is_207_naming_each_rejection_and_keeps_the_good_events() {
    let Some(w) = world().await else { return };
    let mut bad_side = payment("evt_2", "ch_2", 100);
    bad_side["side"] = json!("bank");
    let mut bad_status = payment("evt_3", "ch_3", 100);
    bad_status["status"] = json!("exploded");
    let a = w
        .events(&[payment("evt_1", "ch_1", 2000), bad_side, bad_status])
        .await;
    assert_eq!(a.status, 207, "{}", a.text);
    assert_eq!(
        (a.body["accepted"].clone(), a.body["rejected"].clone()),
        (json!(1), json!(2))
    );
    let results = &a.body["results"];
    assert_eq!(results[0]["status"], "accepted");
    assert_eq!(results[1]["status"], "rejected");
    assert_eq!(results[1]["code"], "invalid_side");
    assert_eq!(results[1]["retryable"], false);
    assert_eq!(results[1]["event_id"], "evt_2");
    assert_eq!(results[2]["code"], "invalid_enum_value");
    assert_eq!(
        results[2]["retryable"], false,
        "an unknown status is terminal"
    );
    assert!(
        results[2]["error"]
            .as_str()
            .is_some_and(|e| e.contains("financial_event_status")),
        "{}",
        a.text
    );
    // A 207 commits: the good event stands, the rejected ones left nothing.
    assert_eq!(w.count("financial_events").await, 1);
    assert_eq!(w.count("raw_events").await, 1);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rejected_event_takes_its_dedupe_marker_with_it_so_the_fixed_retry_is_written() {
    let Some(w) = world().await else { return };
    let mut bad = payment("evt_1", "ch_1", 2000);
    bad["status"] = json!("lost_in_the_mail");
    let first = w.events(&[bad]).await;
    assert_eq!(first.status, 207, "{}", first.text);
    assert_eq!(
        w.count("raw_events").await,
        0,
        "the savepoint rolled the marker back"
    );

    // The same event id, fixed: written, not swallowed as a dedup hit.
    let second = w.events(&[payment("evt_1", "ch_1", 2000)]).await;
    assert_eq!(second.status, 200, "{}", second.text);
    assert_eq!(second.body["results"][0]["dedup"], false);
    assert_eq!(w.financial_events().await.len(), 1);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_per_event_data_rejection_is_terminal_and_named() {
    let Some(w) = world().await else { return };
    let mut bad_time = payment("evt_1", "ch_1", 1);
    bad_time["occurred_at"] = json!("yesterday-ish");
    let mut bad_fee = payment("evt_2", "ch_2", 1);
    bad_fee["fee"] = json!({"minor": "twelve"});
    let mut ledger_payout = payment("evt_3", "ch_3", 1);
    ledger_payout["side"] = json!("ledger");
    ledger_payout["event_type"] = json!("payout");
    let mut no_ref = payment("evt_4", "ch_4", 1);
    no_ref["reference"] = json!("");
    let mut float_amount = payment("evt_5", "ch_5", 1);
    float_amount["amount"]["minor"] = json!(12.5);
    let mut no_anchor = payment("evt_6", "ch_6", 1);
    no_anchor.as_object_mut().map(|m| m.remove("event_id"));
    let a = w
        .events(&[
            bad_time,
            bad_fee,
            ledger_payout,
            no_ref,
            float_amount,
            no_anchor,
        ])
        .await;
    assert_eq!(a.status, 207, "{}", a.text);
    let codes: Vec<&str> = a.body["results"]
        .as_array()
        .map(|r| r.iter().filter_map(|e| e["code"].as_str()).collect())
        .unwrap_or_default();
    assert_eq!(
        codes,
        [
            "invalid_field_value",
            "invalid_field_value",
            "invalid_enum_value",
            "missing_reference",
            "invalid_amount",
            "missing_idempotency_key",
        ]
    );
    assert!(a.body["results"].as_array().is_some_and(|r| {
        r.iter()
            .all(|e| e["retryable"] == false && e["status"] == "rejected")
    }));
    assert_eq!(a.body["accepted"], 0);
    assert_eq!(w.count("raw_events").await, 0);
    assert_eq!(w.count("ledger_entries").await, 0);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_later_status_for_the_same_reference_updates_the_one_row() {
    let Some(w) = world().await else { return };
    let mut pending = payment("evt_1", "ch_1", 2000);
    pending["status"] = json!("pending");
    assert_eq!(w.events(&[pending]).await.status, 200);
    let mut refunded = payment("evt_2", "ch_1", 2000);
    refunded["status"] = json!("refunded");
    assert_eq!(w.events(&[refunded]).await.status, 200);
    let rows = w.financial_events().await;
    assert_eq!(rows.len(), 1, "one payment, two deliveries");
    assert_eq!(rows[0].status, FinancialEventStatus::Refunded);
    assert_eq!(
        w.count("raw_events").await,
        2,
        "both deliveries are archived"
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_idempotency_key_outranks_the_event_id_and_dedupe_is_per_source() {
    let Some(w) = world().await else { return };
    let mut a = payment("evt_1", "ch_1", 2000);
    a["idempotency_key"] = json!("idem_1");
    let mut b = payment("evt_2", "ch_1", 2000);
    b["idempotency_key"] = json!("idem_1");
    let mut other_source = payment("evt_3", "ch_9", 10);
    other_source["idempotency_key"] = json!("idem_1");
    other_source["source"] = json!("adyen");
    let r = w.events(&[a, b, other_source]).await;
    assert_eq!(r.status, 200, "{}", r.text);
    let dedup: Vec<bool> = r.body["results"]
        .as_array()
        .map(|r| r.iter().filter_map(|e| e["dedup"].as_bool()).collect())
        .unwrap_or_default();
    assert_eq!(dedup, [false, true, false]);
    let rows = w.financial_events().await;
    assert_eq!(rows.len(), 2);
    assert!(
        rows.iter()
            .any(|r| r.source == "adyen" && r.external_id == "ch_9")
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dedupe_is_scoped_to_the_workspace() {
    let Some(w) = world().await else { return };
    let other = testkit::seed_workspace(&w.db).await;
    let other_key = testkit::seed_key(&w.db, other, KeyKind::Secret, None, "active").await;
    let ev = [payment("evt_shared", "ch_1", 500)];
    assert_eq!(w.events(&ev).await.body["results"][0]["dedup"], false);
    let theirs = w
        .post(
            "/v1/events",
            Some(&format!("Bearer {other_key}")),
            batch(&ev),
        )
        .await;
    assert_eq!(theirs.status, 200, "{}", theirs.text);
    assert_eq!(theirs.body["results"][0]["dedup"], false);
    assert_eq!(testkit::count(&w.db, "financial_events", other).await, 1);
    testkit::purge(&w.db, other).await;
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn subscriptions_payouts_fees_and_ledger_events_land_in_their_own_tables() {
    let Some(w) = world().await else { return };
    let sub = json!({
        "side": "processor", "event_type": "subscription", "reference": "sub_ref",
        "external_id": "sub_1", "status": "past_due", "interval": "month",
        "amount": {"minor": 2900, "currency": "eur"}, "event_id": "evt_sub",
        "current_period_start": "2026-06-01T00:00:00Z",
        "current_period_end": "2026-07-01T00:00:00Z",
    });
    let po = json!({
        "side": "processor", "event_type": "payout", "reference": "po_1",
        "status": "paid", "arrival_at": "2026-07-03",
        "amount": {"minor": "98000", "currency": "usd"}, "event_id": "evt_po",
    });
    let mut fee = payment("evt_fee", "ch_fee", 10_000);
    fee["fee"] = json!({"minor": 320});
    fee["subscription_id"] = json!("sub_1");
    fee["payout_id"] = json!("po_1");
    fee["trace_id"] = json!("tr_1");
    let book = json!({
        "side": "ledger", "event_type": "refund", "reference": "re_1",
        "amount": {"minor": -500, "currency": "usd"}, "idempotency_key": "row-7",
    });
    let a = w.events(&[sub, po, fee, book]).await;
    assert_eq!(a.status, 200, "{}", a.text);

    let s = subscription::Entity::find()
        .filter(subscription::Column::WorkspaceId.eq(w.ws))
        .one(&w.db)
        .await
        .expect("read")
        .expect("the subscription is written");
    assert_eq!(
        (
            s.external_id.as_str(),
            s.status.as_str(),
            s.interval.as_deref()
        ),
        ("sub_1", "past_due", Some("month")),
        "external_id outranks reference"
    );
    assert_eq!((s.amount_minor, s.currency.as_str()), (2900, "eur"));
    assert_eq!(
        s.current_period_end.map(|t| t.to_rfc3339()).as_deref(),
        Some("2026-07-01T00:00:00+00:00")
    );

    let p = payout::Entity::find()
        .filter(payout::Column::WorkspaceId.eq(w.ws))
        .one(&w.db)
        .await
        .expect("read")
        .expect("the payout is written");
    assert_eq!(p.amount_minor, 98_000, "a numeric string amount is read");
    assert_eq!(p.status.as_deref(), Some("paid"));
    assert_eq!(
        p.arrival_at.map(|t| t.to_rfc3339()).as_deref(),
        Some("2026-07-03T00:00:00+00:00")
    );

    let fe = w.financial_events().await;
    assert_eq!(
        fe.len(),
        1,
        "subscriptions and payouts are not money events"
    );
    assert_eq!(fe[0].fee_minor, Some(320));
    assert_eq!(fe[0].subscription_id.as_deref(), Some("sub_1"));
    assert_eq!(fe[0].payout_id.as_deref(), Some("po_1"));
    assert_eq!(fe[0].trace_id.as_deref(), Some("tr_1"));

    let l = ledger_entry::Entity::find()
        .filter(ledger_entry::Column::WorkspaceId.eq(w.ws))
        .one(&w.db)
        .await
        .expect("read")
        .expect("the ledger row is written");
    assert_eq!(l.entry_type, LedgerEntryType::Refund);
    assert_eq!(l.amount_minor, -500);
    assert_eq!(l.external_ref, "re_1");
    assert_eq!(l.source_filename.as_deref(), Some("sdk"));
    assert_eq!(l.source_row_num, None);
    let raw_types: Vec<String> = raw_event::Entity::find()
        .filter(raw_event::Column::WorkspaceId.eq(w.ws))
        .order_by_asc(raw_event::Column::EventType)
        .all(&w.db)
        .await
        .expect("read")
        .into_iter()
        .map(|r| format!("{}:{}", r.source, r.event_type))
        .collect();
    assert_eq!(
        raw_types,
        [
            "ledger.internal:sdk.ledger.refund",
            "custom:sdk.processor.payment",
            "custom:sdk.processor.payout",
            "custom:sdk.processor.subscription",
        ]
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_environment_is_the_events_tag_then_the_keys_default_and_each_is_registered() {
    let Some(w) = world_with_key_env(Some("qa")).await else {
        return;
    };
    let mut tagged = payment("evt_1", "ch_1", 1);
    tagged["environment"] = json!(" Staging ");
    let untagged = payment("evt_2", "ch_2", 1);
    let mut unusable = payment("evt_3", "ch_3", 1);
    unusable["environment"] = json!("not/allowed");
    let a = w.events(&[tagged, untagged, unusable]).await;
    assert_eq!(a.status, 200, "{}", a.text);
    let envs: Vec<(String, String)> = w
        .financial_events()
        .await
        .into_iter()
        .map(|r| (r.external_id, r.environment))
        .collect();
    assert_eq!(
        envs,
        [
            ("ch_1".to_owned(), "Staging".to_owned()),
            ("ch_2".to_owned(), "qa".to_owned()),
            ("ch_3".to_owned(), "qa".to_owned()),
        ]
    );
    let mut registered: Vec<String> = workspace_environment::Entity::find()
        .filter(workspace_environment::Column::WorkspaceId.eq(w.ws))
        .all(&w.db)
        .await
        .expect("read")
        .into_iter()
        .map(|e| e.slug)
        .collect();
    registered.sort();
    assert!(
        registered.contains(&"Staging".to_owned()) && registered.contains(&"qa".to_owned()),
        "{registered:?}"
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_missing_or_unknown_or_revoked_key_is_a_terminal_401() {
    let Some(w) = world().await else { return };
    let body = batch(&[payment("evt_1", "ch_1", 1)]);
    let missing = w.post("/v1/events", None, body.clone()).await;
    assert_error_body(&missing, 401, "missing_api_key");

    let garbage = w
        .post("/v1/events", Some("Bearer nope"), body.clone())
        .await;
    assert_error_body(&garbage, 401, "missing_api_key");

    let unknown = format!("Bearer ag_sk_test_{}", Uuid::new_v4().simple());
    let unknown = w.post("/v1/events", Some(&unknown), body.clone()).await;
    assert_error_body(&unknown, 401, "invalid_api_key");

    let revoked = testkit::seed_key(&w.db, w.ws, KeyKind::Secret, None, "revoked").await;
    let revoked = w
        .post(
            "/v1/events",
            Some(&format!("Bearer {revoked}")),
            body.clone(),
        )
        .await;
    assert_error_body(&revoked, 401, "invalid_api_key");
    assert_eq!(revoked.body["error"], "invalid or revoked API key");

    // A publishable key cannot write money events.
    let browser = w
        .post(
            "/v1/events",
            Some(&format!("Bearer {}", w.publishable)),
            body,
        )
        .await;
    assert_error_body(&browser, 401, "missing_api_key");
    assert_eq!(w.count("raw_events").await, 0);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_key_is_read_with_or_without_bearer_in_any_case() {
    let Some(w) = world().await else { return };
    for (i, auth) in [
        format!("Bearer {}", w.secret),
        format!("bearer   {}", w.secret),
        format!("  {}  ", w.secret),
        w.secret.clone(),
    ]
    .iter()
    .enumerate()
    {
        let a = w
            .post(
                "/v1/events",
                Some(auth),
                batch(&[payment(&format!("evt_{i}"), &format!("ch_{i}"), 1)]),
            )
            .await;
        assert_eq!(a.status, 200, "{auth:?}: {}", a.text);
    }
    assert_eq!(w.count("financial_events").await, 4);
    w.done().await;
}

/// The `#[public]` ingest routes hold no ability, so the stamp must be an
/// unscoped write (`Repo::update_many_unscoped`): the scoped `update_many`
/// would touch no row and the key's `last_used_at` would never move.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_secret_key_used_to_ingest_is_stamped_last_used() {
    let Some(w) = world().await else { return };
    let a = w.events(&[payment("evt_1", "ch_1", 1)]).await;
    assert_eq!(a.status, 200, "{}", a.text);
    let keys = api_key::Entity::find()
        .filter(api_key::Column::WorkspaceId.eq(w.ws))
        .all(&w.db)
        .await
        .expect("read");
    let stamped = |kind: &str| {
        keys.iter()
            .find(|k| k.kind == kind)
            .map(|k| k.last_used_at.is_some())
    };
    let (publishable, secret) = (stamped("publishable"), stamped("secret"));
    w.done().await;
    assert_eq!(publishable, Some(false));
    assert_eq!(secret, Some(true));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_key_is_checked_before_the_body_is_read() {
    let Some(w) = world().await else { return };
    let a = w.post("/v1/events", None, "{not json").await;
    assert_error_body(&a, 401, "missing_api_key");
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_malformed_envelope_is_a_terminal_400() {
    let Some(w) = world().await else { return };
    let auth = format!("Bearer {}", w.secret);
    for (body, code) in [
        ("{not json", "invalid_json"),
        ("", "invalid_json"),
        ("{}", "empty_batch"),
        (r#"{"events": []}"#, "empty_batch"),
        (r#"{"events": {"a": 1}}"#, "empty_batch"),
        (r#"[{"side": "processor"}]"#, "empty_batch"),
    ] {
        let a = w.post("/v1/events", Some(&auth), body).await;
        assert_error_body(&a, 400, code);
    }
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn more_than_a_thousand_events_is_a_terminal_413_and_a_thousand_is_read() {
    let Some(w) = world().await else { return };
    let auth = format!("Bearer {}", w.secret);
    let junk = |n: usize| batch(&vec![json!({"side": "nowhere"}); n]);
    let big = w.post("/v1/events", Some(&auth), junk(1001)).await;
    assert_error_body(&big, 413, "batch_too_large");
    assert_eq!(big.body["error"], "too many events (max 1000)");

    // At the bound the batch is read, event by event.
    let at_bound = w.post("/v1/events", Some(&auth), junk(1000)).await;
    assert_eq!(
        at_bound.status,
        207,
        "{}",
        &at_bound.text[..200.min(at_bound.text.len())]
    );
    assert_eq!(at_bound.body["rejected"], 1000);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_callers_request_id_is_echoed_and_a_bad_one_is_replaced() {
    let Some(w) = world().await else { return };
    let ok = w
        .post_with("/v1/events", None, Some("req-abc_123"), batch(&[]))
        .await;
    assert_eq!(ok.request_id.as_deref(), Some("req-abc_123"));
    assert_eq!(ok.body["request_id"], "req-abc_123");

    let success = w
        .post_with(
            "/v1/events",
            Some(&w.secret),
            Some("req-success"),
            batch(&[payment("evt_1", "ch_1", 1)]),
        )
        .await;
    assert_eq!(success.status, 200);
    assert_eq!(
        success.request_id.as_deref(),
        Some("req-success"),
        "a success carries the id too"
    );

    for bad in ["has space", &"x".repeat(129)] {
        let a = w.post_with("/v1/events", None, Some(bad), batch(&[])).await;
        let id = a.request_id.clone().unwrap_or_default();
        assert!(
            !id.is_empty() && id != bad,
            "{bad:?} was not replaced: {id:?}"
        );
        assert_eq!(a.body["request_id"].as_str(), Some(id.as_str()));
    }
    let at_limit = "y".repeat(128);
    let a = w
        .post_with("/v1/events", None, Some(&at_limit), batch(&[]))
        .await;
    assert_eq!(a.request_id.as_deref(), Some(at_limit.as_str()));
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_a_request_id_one_is_generated_per_request() {
    let Some(w) = world().await else { return };
    let a = w.post("/v1/events", None, "{}").await;
    let b = w.post("/v1/events", None, "{}").await;
    let (a_id, b_id) = (
        a.request_id.clone().unwrap_or_default(),
        b.request_id.clone().unwrap_or_default(),
    );
    for id in [&a_id, &b_id] {
        assert_eq!(id.len(), 32, "{id:?}");
        assert!(id.bytes().all(|c| c.is_ascii_hexdigit()), "{id:?}");
    }
    assert_ne!(a_id, b_id);
    assert_eq!(a.body["request_id"].as_str(), Some(a_id.as_str()));
    w.done().await;
}

// --------------------------------------------------------- /v1/client-events

fn crumb(trace: &str, name: &str) -> Value {
    json!({"trace_id": trace, "name": name})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_events_take_a_publishable_key_only() {
    let Some(w) = world().await else { return };
    let body = batch(&[crumb("tr_1", "checkout_started")]);
    let secret = w
        .post(
            "/v1/client-events",
            Some(&format!("Bearer {}", w.secret)),
            body.clone(),
        )
        .await;
    assert_error_body(&secret, 401, "missing_api_key");
    assert_eq!(
        secret.body["error"],
        "a publishable key (ag_pk_…) is required"
    );

    // Shaped like a publishable key but stored as a secret one.
    let disguised = format!("ag_pk_test_{}", Uuid::new_v4().simple());
    testkit::exec(
        &w.db,
        "insert into api_keys (workspace_id, key_prefix, key_hash, masked_display, kind) values ($1, $2, $3, 'x', 'secret')",
        vec![
            w.ws.into(),
            crate::common::keys::key_prefix(&disguised).into(),
            crate::common::keys::hash_api_key(&disguised).into(),
        ],
    )
    .await;
    let wrong = w
        .post(
            "/v1/client-events",
            Some(&format!("Bearer {disguised}")),
            body.clone(),
        )
        .await;
    assert_error_body(&wrong, 401, "wrong_key_kind");

    let revoked = testkit::seed_key(&w.db, w.ws, KeyKind::Publishable, None, "revoked").await;
    let revoked = w
        .post(
            "/v1/client-events",
            Some(&format!("Bearer {revoked}")),
            body,
        )
        .await;
    assert_error_body(&revoked, 401, "invalid_api_key");
    assert_eq!(
        revoked.body["error"],
        "invalid or revoked publishable API key"
    );
    assert_eq!(w.count("client_events").await, 0);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_events_drop_malformed_breadcrumbs_and_write_the_rest() {
    let Some(w) = world_with_key_env(Some("preview")).await else {
        return;
    };
    let auth = format!("Bearer {}", w.publishable);
    let events = [
        json!({"trace_id": "tr_1", "name": "checkout_started", "reference": 123,
               "data": {"cart": 3}, "environment": "prod-eu",
               "occurred_at": "2026-07-01T10:00:00Z"}),
        json!({"trace_id": "tr_1", "name": "redirect_to_processor", "data": null}),
        json!({"trace_id": "", "name": "no_trace"}),
        json!({"trace_id": "tr_2"}),
        json!("not an object"),
    ];
    let a = w
        .post("/v1/client-events", Some(&auth), batch(&events))
        .await;
    assert_eq!(a.status, 200, "{}", a.text);
    assert_eq!(a.body, json!({"accepted": 2}));
    let rows = client_event::Entity::find()
        .filter(client_event::Column::WorkspaceId.eq(w.ws))
        .order_by_asc(client_event::Column::Name)
        .all(&w.db)
        .await
        .expect("read");
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].name, "checkout_started");
    assert_eq!(rows[0].reference.as_deref(), Some("123"));
    assert_eq!(rows[0].data, json!({"cart": 3}));
    assert_eq!(rows[0].environment, "prod-eu");
    assert_eq!(
        rows[0].occurred_at.to_rfc3339(),
        "2026-07-01T10:00:00+00:00"
    );
    assert_eq!(rows[1].data, json!({}), "null data is stored as {{}}");
    assert_eq!(rows[1].environment, "preview", "the key's default");
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_events_refuse_an_all_malformed_or_oversized_or_unreadable_batch() {
    let Some(w) = world().await else { return };
    let auth = format!("Bearer {}", w.publishable);
    let none_valid = w
        .post(
            "/v1/client-events",
            Some(&auth),
            batch(&[json!({"name": "x"})]),
        )
        .await;
    assert_error_body(&none_valid, 400, "invalid_breadcrumb");

    let big = w
        .post(
            "/v1/client-events",
            Some(&auth),
            batch(&vec![crumb("t", "n"); 501]),
        )
        .await;
    assert_error_body(&big, 413, "batch_too_large");

    let at_bound = w
        .post(
            "/v1/client-events",
            Some(&auth),
            batch(&vec![crumb("t", "n"); 500]),
        )
        .await;
    assert_eq!(at_bound.status, 200, "{}", at_bound.text);
    assert_eq!(at_bound.body["accepted"], 500);

    let unreadable = w.post("/v1/client-events", Some(&auth), "nope").await;
    assert_error_body(&unreadable, 400, "invalid_json");
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_batch_with_an_unreadable_timestamp_is_a_422_and_writes_nothing() {
    let Some(w) = world().await else { return };
    let auth = format!("Bearer {}", w.publishable);
    let mut bad = crumb("tr_1", "b");
    bad["occurred_at"] = json!("the other day");
    let a = w
        .post(
            "/v1/client-events",
            Some(&auth),
            batch(&[crumb("tr_1", "a"), bad]),
        )
        .await;
    assert_error_body(&a, 422, "invalid_field_value");
    assert_eq!(w.count("client_events").await, 0, "all or nothing");
    w.done().await;
}

// --------------------------------------------------------------- /v1/deploys

async fn deploys(w: &World) -> Vec<deploy::Model> {
    deploy::Entity::find()
        .filter(deploy::Column::WorkspaceId.eq(w.ws))
        .order_by_asc(deploy::Column::Release)
        .all(&w.db)
        .await
        .expect("read")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deploy_marker_is_recorded_and_its_id_answered() {
    let Some(w) = world().await else { return };
    let auth = format!("Bearer {}", w.secret);
    let a = w
        .post(
            "/v1/deploys",
            Some(&auth),
            json!({"release": "  v2.3.0 ", "environment": "staging", "source": "sdk",
                   "deployed_at": "2026-07-01T12:00:00Z"})
            .to_string(),
        )
        .await;
    assert_eq!(a.status, 200, "{}", a.text);
    assert_eq!(testkit::keys(&a.body), ["id"]);
    let rows = deploys(&w).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(a.body["id"], rows[0].id.to_string());
    assert_eq!(rows[0].release, "v2.3.0");
    assert_eq!(rows[0].environment, "staging");
    assert_eq!(rows[0].source, "sdk");
    assert_eq!(
        rows[0].deployed_at.to_rfc3339(),
        "2026-07-01T12:00:00+00:00"
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deploy_defaults_its_source_environment_and_time() {
    let Some(w) = world_with_key_env(Some("canary")).await else {
        return;
    };
    let auth = format!("Bearer {}", w.secret);
    let before = chrono::Utc::now() - chrono::TimeDelta::seconds(5);
    let a = w
        .post(
            "/v1/deploys",
            Some(&auth),
            json!({"release": "abc123", "source": "dashboard", "deployed_at": "soon"}).to_string(),
        )
        .await;
    assert_eq!(a.status, 200, "{}", a.text);
    let rows = deploys(&w).await;
    assert_eq!(
        rows[0].source, "api",
        "only `sdk` is kept; anything else is `api`"
    );
    assert_eq!(rows[0].environment, "canary");
    assert!(
        rows[0].deployed_at >= before,
        "an unreadable deployed_at is now"
    );
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deploy_without_a_usable_release_or_body_or_secret_key_is_refused() {
    let Some(w) = world().await else { return };
    let auth = format!("Bearer {}", w.secret);
    for body in [
        json!({}).to_string(),
        json!({"release": "   "}).to_string(),
        json!({"release": "a\tb"}).to_string(),
        json!({"release": 7}).to_string(),
        json!({"release": "x".repeat(201)}).to_string(),
    ] {
        let a = w.post("/v1/deploys", Some(&auth), body.clone()).await;
        assert_error_body(&a, 400, "invalid_release");
    }
    let a = w.post("/v1/deploys", Some(&auth), "release=v1").await;
    assert_error_body(&a, 400, "invalid_json");
    let a = w
        .post(
            "/v1/deploys",
            Some(&format!("Bearer {}", w.publishable)),
            json!({"release": "v1"}).to_string(),
        )
        .await;
    assert_error_body(&a, 401, "missing_api_key");
    assert!(deploys(&w).await.is_empty());
    w.done().await;
}
