//! What the suites running against real infrastructure share: the Postgres
//! they reach (`ANGELA_TEST_DATABASE_URL`, else the dev stack's), the AWS
//! emulator (`ANGELA_TEST_AWS_ENDPOINT`, unset ⇒ those suites skip), seeding
//! and purging a fresh workspace per test so suites run in parallel, and a
//! queue backend that records what it is handed.
//!
//! Seeds and assertions talk to the database directly, outside any unit of
//! work: what they read is what the code under test committed.

use std::sync::{Arc, Mutex, PoisonError};

use nest_rs::core::async_trait;
use nest_rs::queue::{
    Capabilities, Envelope, JobProducer, Jobs, PushOptions, QueueBackend, QueueError, QueueName,
};
use sea_orm::{
    ConnectOptions, ConnectionTrait, Database, DatabaseConnection, DbBackend, Statement, Value,
};
use uuid::Uuid;

use crate::common::keys::{KeyKind, hash_api_key, key_prefix};

/// The dev stack's database (`supabase start`).
const DEFAULT_DATABASE_URL: &str =
    "postgres://postgres:postgres@localhost:54322/postgres?sslmode=disable";

#[allow(
    clippy::disallowed_methods,
    reason = "the suite's own infrastructure override"
)]
fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

pub fn database_url() -> String {
    var("ANGELA_TEST_DATABASE_URL").unwrap_or_else(|| DEFAULT_DATABASE_URL.to_owned())
}

/// The test database, or `None` (said once) when it cannot be reached.
pub async fn database() -> Option<DatabaseConnection> {
    let mut options = ConnectOptions::new(database_url());
    options
        .max_connections(4)
        .connect_timeout(std::time::Duration::from_secs(5))
        .sqlx_logging(false);
    let db = match Database::connect(options).await {
        Ok(db) => db,
        Err(e) => {
            eprintln!("skipped: no Postgres at the test database URL ({e})");
            return None;
        }
    };
    // A database without angela's schema (a bare `postgres`) is no test bed.
    let probe = Statement::from_string(
        DbBackend::Postgres,
        "select 1 from workspaces, nestrs_outbox limit 0",
    );
    if let Err(e) = db.query_all_raw(probe).await {
        eprintln!("skipped: the test database has no angela schema ({e})");
        return None;
    }
    Some(db)
}

/// The AWS emulator's endpoint (`http://localhost:9324`), or `None` (said)
/// when the suite runs without one.
pub fn aws_endpoint() -> Option<String> {
    let endpoint = var("ANGELA_TEST_AWS_ENDPOINT");
    if endpoint.is_none() {
        eprintln!("skipped: ANGELA_TEST_AWS_ENDPOINT is not set");
    }
    endpoint
}

pub async fn exec(db: &DatabaseConnection, sql: &str, values: Vec<Value>) -> u64 {
    db.execute_raw(Statement::from_sql_and_values(
        DbBackend::Postgres,
        sql,
        values,
    ))
    .await
    .unwrap_or_else(|e| panic!("{sql}: {e}"))
    .rows_affected()
}

/// One scalar the query answers (`count(*)`, a column of one row).
pub async fn scalar<T: sea_orm::TryGetable>(
    db: &DatabaseConnection,
    sql: &str,
    values: Vec<Value>,
) -> T {
    let row = db
        .query_one_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            sql,
            values,
        ))
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
        .unwrap_or_else(|| panic!("{sql}: no row"));
    row.try_get_by_index::<T>(0)
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
}

/// `count(*)` of `table` rows of workspace `ws`.
pub async fn count(db: &DatabaseConnection, table: &str, ws: Uuid) -> i64 {
    scalar(
        db,
        &format!("select count(*) from {table} where workspace_id = $1"),
        vec![ws.into()],
    )
    .await
}

/// A fresh, active workspace.
pub async fn seed_workspace(db: &DatabaseConnection) -> Uuid {
    let ws = Uuid::new_v4();
    exec(
        db,
        "insert into workspaces (id, name, onboarding_status) values ($1, $2, 'active')",
        vec![ws.into(), format!("rust test {ws}").into()],
    )
    .await;
    ws
}

/// A key of `kind` for `ws`, stored as the dashboard stores one (hash and
/// prefix only); answers the plaintext.
pub async fn seed_key(
    db: &DatabaseConnection,
    ws: Uuid,
    kind: KeyKind,
    env_slug: Option<&str>,
    status: &str,
) -> String {
    let tag = match kind {
        KeyKind::Secret => "ag_sk_test_",
        KeyKind::Publishable => "ag_pk_test_",
    };
    let key = format!("{tag}{}", Uuid::new_v4().simple());
    exec(
        db,
        "insert into api_keys (workspace_id, key_prefix, key_hash, masked_display, kind, env_slug, status) \
         values ($1, $2, $3, $4, $5, $6, $7)",
        vec![
            ws.into(),
            key_prefix(&key).into(),
            hash_api_key(&key).into(),
            format!("{}…", key_prefix(&key)).into(),
            kind.as_str().into(),
            env_slug.map(str::to_owned).into(),
            status.into(),
        ],
    )
    .await;
    key
}

/// Everything a test wrote under `ws`, children first, then the workspace.
pub async fn purge(db: &DatabaseConnection, ws: Uuid) {
    for table in [
        "incidents",
        "suspect_deploys",
        "source_health",
        "reconciliation_runs",
        "financial_events",
        "payouts",
        "subscriptions",
        "ledger_entries",
        "ledger_imports",
        "client_events",
        "deploys",
        "raw_events",
        "api_keys",
        "workspace_environments",
    ] {
        exec(
            db,
            &format!("delete from {table} where workspace_id = $1"),
            vec![ws.into()],
        )
        .await;
    }
    exec(db, "delete from workspaces where id = $1", vec![ws.into()]).await;
}

/// The outbox records whose sealed job mentions `needle` (a Stripe event id).
pub async fn outbox_jobs(db: &DatabaseConnection, needle: &str) -> Vec<serde_json::Value> {
    let rows = db
        .query_all_raw(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "select queue, sealed from nestrs_outbox where position($1 in sealed) > 0 order by seq",
            vec![needle.into()],
        ))
        .await
        .unwrap_or_else(|e| panic!("outbox read: {e}"));
    rows.iter()
        .map(|row| {
            let queue: String = row.try_get("", "queue").unwrap_or_default();
            let sealed: String = row.try_get("", "sealed").unwrap_or_default();
            let mut sealed: serde_json::Value =
                serde_json::from_str(&sealed).unwrap_or(serde_json::Value::Null);
            if let Some(map) = sealed.as_object_mut() {
                map.insert("__queue".into(), queue.into());
            }
            sealed
        })
        .collect()
}

pub async fn purge_outbox(db: &DatabaseConnection, needle: &str) {
    exec(
        db,
        "delete from nestrs_outbox where position($1 in sealed) > 0",
        vec![needle.into()],
    )
    .await;
}

static RECORDING: QueueBackend = QueueBackend::new("recording", Capabilities::NONE);

/// A queue backend keeping every job it is handed, or refusing them all.
#[derive(Default)]
pub struct RecordingProducer {
    refuse: bool,
    jobs: Mutex<Vec<(String, serde_json::Value)>>,
}

impl RecordingProducer {
    pub fn refusing() -> Self {
        Self {
            refuse: true,
            ..Self::default()
        }
    }

    /// `(queue, envelope)` of every job filed, in order.
    pub fn jobs(&self) -> Vec<(String, serde_json::Value)> {
        self.jobs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    pub fn into_jobs(self: &Arc<Self>) -> Jobs {
        Jobs::new(Arc::clone(self) as Arc<dyn JobProducer>)
    }
}

#[async_trait]
impl JobProducer for RecordingProducer {
    fn backend(&self) -> &'static QueueBackend {
        &RECORDING
    }

    async fn enqueue(
        &self,
        queue: &QueueName,
        envelopes: Vec<Envelope>,
        _: &PushOptions,
    ) -> Result<(), QueueError> {
        if self.refuse {
            return Err(QueueError::Backend(Box::new(std::io::Error::other(
                "the queue is down",
            ))));
        }
        let mut jobs = self.jobs.lock().unwrap_or_else(PoisonError::into_inner);
        for envelope in envelopes {
            jobs.push((queue.to_string(), envelope.into_json()));
        }
        Ok(())
    }
}

/// The api app's HTTP surface (ingest and the Stripe webhook) over the test
/// database, its queue the given backend; jobs pushed inside a request land
/// in the outbox with the request's writes.
#[nest_rs::core::module(imports = [
    nest_rs::seaorm::SeaOrmDatabaseModule,
    crate::ingest::IngestModule,
    crate::webhook::WebhookModule,
])]
pub struct ApiHarness;

pub async fn api_app(
    db: &DatabaseConnection,
    config: crate::common::config::AngelaConfig,
    producer: &Arc<RecordingProducer>,
) -> nest_rs::testing::TestApp {
    nest_rs::testing::TestApp::builder()
        .module::<ApiHarness>()
        .provide(db.clone())
        .provide(nest_rs::seaorm::SeaOrmConfig::default())
        .provide(config)
        .provide(producer.into_jobs())
        .build()
        .await
        .expect("the api harness boots")
}

/// A response, read whole.
#[derive(Debug)]
pub struct Answer {
    pub status: u16,
    /// `x-request-id`, as sent back.
    pub request_id: Option<String>,
    pub text: String,
    /// The body as JSON; `Null` when it is not.
    pub body: serde_json::Value,
}

pub async fn answer(resp: nest_rs::testing::TestResponse) -> Answer {
    let mut resp = resp.0;
    let status = resp.status().as_u16();
    let request_id = resp
        .headers()
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let bytes = resp
        .take_body()
        .into_bytes()
        .await
        .unwrap_or_else(|e| panic!("the body could not be read: {e}"));
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let body = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    Answer {
        status,
        request_id,
        text,
        body,
    }
}

/// The keys of a JSON object, sorted.
pub fn keys(v: &serde_json::Value) -> Vec<&str> {
    let mut keys: Vec<&str> = v
        .as_object()
        .map(|m| m.keys().map(String::as_str).collect())
        .unwrap_or_default();
    keys.sort_unstable();
    keys
}
