//! [`LedgerImportService`] against Postgres over a real object store: an
//! in-process one (`memory:///`) whenever the database is up, and the AWS
//! emulator's S3 when `ANGELA_TEST_AWS_ENDPOINT` names it. Then the
//! `ledger-uploads` listener fed the S3 notifications SQS would hand it.
//!
//! Each test owns a fresh workspace and fresh object keys.

use std::sync::Arc;

use nest_rs::config::Surface;
use nest_rs::core::{Secret, module};
use nest_rs::seaorm::{SeaOrmConfig, SeaOrmDatabaseModule};
use nest_rs::sqs::{ForeignMessage, SqsListener};
use nest_rs::storage::{Storage, StorageConfig};
use nest_rs::testing::TestApp;
use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder};
use serde_json::json;
use uuid::Uuid;

use super::{ImportOutcome, LedgerImportService, LedgerModule, LedgerUploadsListener};
use crate::common::AngelaError;
use crate::common::config::AngelaConfig;
use crate::entities::{LedgerEntryType, ledger_entry, ledger_import};
use crate::testkit;

#[module(imports = [SeaOrmDatabaseModule, LedgerModule])]
struct Harness;

const HEADER: &str = "external_ref,type,amount,currency,timestamp\n";

fn memory() -> StorageConfig {
    StorageConfig {
        url: "memory:///".into(),
        ..StorageConfig::default()
    }
}

/// The emulator's ledger bucket, or `None` (said) without one.
fn emulator() -> Option<StorageConfig> {
    Some(StorageConfig {
        url: "s3://angela-ledgers".into(),
        endpoint: Some(testkit::aws_endpoint()?),
        region: "us-east-1".into(),
        force_path_style: true,
        access_key: Secret::from("test"),
        secret_key: Secret::from("test"),
        allow_http: Surface::Open,
        ..StorageConfig::default()
    })
}

struct World {
    db: DatabaseConnection,
    app: TestApp,
    /// The deployment's own workspace: where an untagged upload lands.
    ws: Uuid,
    storage: Arc<Storage>,
    svc: Arc<LedgerImportService>,
    keys: Vec<String>,
    others: Vec<Uuid>,
}

async fn world(storage: StorageConfig) -> Option<World> {
    let db = testkit::database().await?;
    let ws = testkit::seed_workspace(&db).await;
    let app = TestApp::builder()
        .module::<Harness>()
        .provide(db.clone())
        .provide(SeaOrmConfig::default())
        .provide(storage)
        .provide(AngelaConfig {
            workspace_id: ws,
            ..AngelaConfig::default()
        })
        .build()
        .await
        .expect("the harness boots");
    let storage = app
        .container()
        .get::<Storage>()
        .expect("storage is provided");
    let svc = app
        .container()
        .get::<LedgerImportService>()
        .expect("the import service is provided");
    Some(World {
        db,
        app,
        ws,
        storage,
        svc,
        keys: Vec::new(),
        others: Vec::new(),
    })
}

impl World {
    /// A fresh key under this test's prefix.
    fn key(&mut self, name: &str) -> String {
        let key = format!("tests/{}/{}/{name}", self.ws, Uuid::new_v4().simple());
        self.keys.push(key.clone());
        key
    }

    async fn put(&self, key: &str, csv: &str, metadata: &[(&str, &str)]) {
        self.storage
            .put_bytes_with_metadata(
                key,
                csv.as_bytes().to_vec(),
                "text/csv",
                metadata.iter().copied(),
            )
            .await
            .expect("uploaded");
    }

    async fn import(&self, key: &str) -> Result<ImportOutcome, AngelaError> {
        self.app.system_unit(|| self.svc.import(key)).await
    }

    async fn imported(&self, key: &str) -> (Uuid, usize, Vec<super::parse::RowError>) {
        match self.import(key).await.expect("imported") {
            ImportOutcome::Imported {
                batch_id,
                inserted,
                errors,
            } => (batch_id, inserted, errors),
            other => panic!("expected an import, got {other:?}"),
        }
    }

    async fn rows_of(&self, ws: Uuid) -> Vec<ledger_entry::Model> {
        ledger_entry::Entity::find()
            .filter(ledger_entry::Column::WorkspaceId.eq(ws))
            .order_by_asc(ledger_entry::Column::SourceRowNum)
            .all(&self.db)
            .await
            .expect("read")
    }

    async fn rows(&self) -> Vec<ledger_entry::Model> {
        self.rows_of(self.ws).await
    }

    async fn record(&self, key: &str) -> Option<ledger_import::Model> {
        ledger_import::Entity::find_by_id(key.to_owned())
            .one(&self.db)
            .await
            .expect("read")
    }

    async fn other_workspace(&mut self) -> Uuid {
        let ws = testkit::seed_workspace(&self.db).await;
        self.others.push(ws);
        ws
    }

    async fn done(self) {
        for key in &self.keys {
            let _ = self.storage.delete(key).await;
        }
        for ws in self.others.iter().chain([&self.ws]) {
            testkit::purge(&self.db, *ws).await;
        }
        self.app.close().await;
    }
}

/// The lifecycle every store must give: import, a redelivery skipped on the
/// same ETag, a corrected upload re-imported in place, a deleted object
/// reported missing.
async fn import_lifecycle(mut w: World) {
    let key = w.key("ledger.csv");
    w.put(
        &key,
        &format!(
            "{HEADER}ch_1,payment,20.00,USD,2026-07-01T10:00:00Z\nre_1,refund,5.00,usd,2026-07-02\n"
        ),
        &[],
    )
    .await;
    let (batch, inserted, errors) = w.imported(&key).await;
    assert_eq!((inserted, errors.len()), (2, 0));
    let rows = w.rows().await;
    assert_eq!(rows.len(), 2);
    assert_eq!(
        (
            rows[0].external_ref.as_str(),
            rows[0].entry_type,
            rows[0].amount_minor,
            rows[0].currency.as_str()
        ),
        ("ch_1", LedgerEntryType::Payment, 2000, "usd")
    );
    assert_eq!(rows[1].entry_type, LedgerEntryType::Refund);
    assert_eq!(
        rows[0].source_filename.as_deref(),
        Some("ledger.csv"),
        "the key's basename"
    );
    assert_eq!(
        rows.iter().map(|r| r.source_row_num).collect::<Vec<_>>(),
        [Some(2), Some(3)]
    );
    assert!(rows.iter().all(|r| r.import_batch_id == Some(batch)));
    assert!(
        rows.iter().all(|r| r.environment == "production"),
        "untagged ⇒ production"
    );
    let record = w.record(&key).await.expect("the import is recorded");
    assert!(!record.etag.is_empty());
    assert_eq!(
        (record.inserted, record.rejected, record.batch_id),
        (2, 0, batch)
    );
    assert_eq!(record.workspace_id, w.ws);

    // A redelivered notification for the same version writes nothing.
    assert!(matches!(
        w.import(&key).await,
        Ok(ImportOutcome::AlreadyImported)
    ));
    assert_eq!(w.rows().await.len(), 2);

    // A corrected upload (new ETag) re-imports into the same row slots.
    w.put(
        &key,
        &format!(
            "{HEADER}ch_1,payment,21.00,usd,2026-07-01T10:00:00Z\nre_1,refund,5.00,usd,2026-07-02\n"
        ),
        &[],
    )
    .await;
    let (rebatch, inserted, _) = w.imported(&key).await;
    assert_eq!(inserted, 2);
    assert_ne!(rebatch, batch);
    let rows = w.rows().await;
    assert_eq!(rows.len(), 2, "re-imported in place, not duplicated");
    assert_eq!(rows[0].amount_minor, 2100);
    assert!(rows.iter().all(|r| r.import_batch_id == Some(rebatch)));
    let record = w.record(&key).await.expect("recorded");
    assert_eq!(record.batch_id, rebatch);

    // Deleted before its notification was handled: nothing to do.
    w.storage.delete(&key).await.expect("deleted");
    assert!(matches!(w.import(&key).await, Ok(ImportOutcome::Missing)));
    assert!(matches!(
        w.import("tests/never/uploaded.csv").await,
        Ok(ImportOutcome::Missing)
    ));
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_object_imports_once_per_version_in_an_in_process_store() {
    let Some(w) = world(memory()).await else {
        return;
    };
    import_lifecycle(w).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_object_imports_once_per_version_in_the_emulators_s3() {
    let Some(config) = emulator() else { return };
    let Some(w) = world(config).await else { return };
    import_lifecycle(w).await;
}

/// The uploader's object metadata names the workspace and environment.
async fn metadata_is_honoured(mut w: World) {
    let tenant = w.other_workspace().await;
    let tenant_text = tenant.to_string();
    let key = w.key("tagged.csv");
    w.put(
        &key,
        &format!("{HEADER}ch_1,payment,1.00,usd,2026-07-01\n"),
        &[
            ("environment", "Staging"),
            ("workspace-id", tenant_text.as_str()),
        ],
    )
    .await;
    w.imported(&key).await;
    let rows = w.rows_of(tenant).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].environment, "Staging");
    assert!(
        w.rows().await.is_empty(),
        "nothing lands in the fallback workspace"
    );
    let record = w.record(&key).await.expect("recorded");
    assert_eq!(
        (record.workspace_id, record.environment.as_str()),
        (tenant, "Staging")
    );

    // Unusable tags fall back: the deployment's workspace, production.
    let key = w.key("badly-tagged.csv");
    w.put(
        &key,
        &format!("{HEADER}ch_2,payment,1.00,usd,2026-07-01\n"),
        &[("environment", "not allowed"), ("workspace-id", "acme")],
    )
    .await;
    w.imported(&key).await;
    let rows = w.rows().await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].environment, "production");
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn object_metadata_names_the_workspace_and_environment_in_process() {
    let Some(w) = world(memory()).await else {
        return;
    };
    metadata_is_honoured(w).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn object_metadata_names_the_workspace_and_environment_in_s3() {
    let Some(config) = emulator() else { return };
    let Some(w) = world(config).await else { return };
    metadata_is_honoured(w).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rejected_rows_are_counted_and_never_sink_the_good_ones() {
    let Some(mut w) = world(memory()).await else {
        return;
    };
    let key = w.key("mixed.csv");
    w.put(
        &key,
        &format!(
            "{HEADER}ch_ok,payment,10.00,usd,2026-07-01\n\
             ch_bad_type,transfer,10.00,usd,2026-07-01\n\
             ch_bad_amount,payment,ten,usd,2026-07-01\n\
             ch_bad_date,payment,10.00,usd,someday\n\
             ,payment,10.00,usd,2026-07-01\n\
             ch_ok_too,sale,3.50,eur,2026-07-02\n"
        ),
        &[],
    )
    .await;
    let (_, inserted, errors) = w.imported(&key).await;
    assert_eq!(inserted, 2);
    assert_eq!(
        errors.iter().map(|e| e.row).collect::<Vec<_>>(),
        [3, 4, 5, 6],
        "{errors:?}"
    );
    let rows = w.rows().await;
    assert_eq!(
        rows.iter()
            .map(|r| (r.external_ref.as_str(), r.source_row_num))
            .collect::<Vec<_>>(),
        [("ch_ok", Some(2)), ("ch_ok_too", Some(7))]
    );
    let record = w.record(&key).await.expect("recorded");
    assert_eq!((record.inserted, record.rejected), (2, 4));
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_with_no_good_rows_is_still_recorded_so_a_redelivery_is_skipped() {
    let Some(mut w) = world(memory()).await else {
        return;
    };
    let key = w.key("junk.csv");
    w.put(&key, "this is,not,a ledger\n1,2,3\n", &[]).await;
    let (_, inserted, errors) = w.imported(&key).await;
    assert_eq!((inserted, errors.len()), (0, 1));
    assert!(matches!(
        w.import(&key).await,
        Ok(ImportOutcome::AlreadyImported)
    ));
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_same_file_in_two_environments_keeps_two_sets_of_rows() {
    let Some(mut w) = world(memory()).await else {
        return;
    };
    let csv = format!("{HEADER}ch_1,payment,1.00,usd,2026-07-01\n");
    for env in ["staging", "production"] {
        let key = w.key("ledger.csv");
        w.put(&key, &csv, &[("environment", env)]).await;
        w.imported(&key).await;
    }
    let mut envs: Vec<String> = w.rows().await.into_iter().map(|r| r.environment).collect();
    envs.sort();
    assert_eq!(envs, ["production", "staging"]);
    w.done().await;
}

/// Re-uploading a corrected file that drops a line leaves the dropped line's
/// row behind: the import upserts the new file's slots but never removes the
/// old file's surplus ones, so a duplicate fixed by deleting a line is never
/// cleared. (Removing them needs care: an incident may reference the row.)
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "known gap: a shorter re-upload leaves the dropped lines' rows behind"]
async fn a_corrected_upload_that_drops_a_line_drops_its_row() {
    let Some(mut w) = world(memory()).await else {
        return;
    };
    let key = w.key("ledger.csv");
    w.put(
        &key,
        &format!("{HEADER}ch_1,payment,1.00,usd,2026-07-01\nch_1,payment,1.00,usd,2026-07-01\n"),
        &[],
    )
    .await;
    w.imported(&key).await;
    w.put(
        &key,
        &format!("{HEADER}ch_1,payment,1.00,usd,2026-07-01\n"),
        &[],
    )
    .await;
    w.imported(&key).await;
    let left = w.rows().await.len();
    w.done().await;
    assert_eq!(left, 1);
}

// ------------------------------------------------------- the uploads listener

fn notification(event_name: &str, encoded_key: &str) -> ForeignMessage {
    let body = json!({"Records": [{
        "eventVersion": "2.1", "eventSource": "aws:s3", "awsRegion": "us-east-1",
        "eventTime": "2026-07-01T10:00:00.000Z", "eventName": event_name,
        "s3": {"bucket": {"name": "angela-ledgers"},
               "object": {"key": encoded_key, "size": 10, "eTag": "x", "sequencer": "1"}},
    }]});
    ForeignMessage::new(body.to_string(), "msg-1", 1)
}

impl World {
    async fn handle(&self, message: ForeignMessage) -> anyhow::Result<()> {
        let listener = LedgerUploadsListener {
            ledger: Arc::clone(&self.svc),
        };
        self.app.system_unit(|| listener.handle(message)).await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_listener_imports_a_created_object_by_its_decoded_key() {
    let Some(mut w) = world(memory()).await else {
        return;
    };
    let key = w.key("June ledger.csv");
    w.put(
        &key,
        &format!("{HEADER}ch_1,payment,1.00,usd,2026-07-01\n"),
        &[],
    )
    .await;
    let encoded = key.replace(' ', "+");
    w.handle(notification("ObjectCreated:Put", &encoded))
        .await
        .expect("handled");
    let rows = w.rows().await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].source_filename.as_deref(), Some("June ledger.csv"));
    // A redelivery of the same notification is a no-op.
    w.handle(notification("ObjectCreated:Put", &encoded))
        .await
        .expect("handled");
    assert_eq!(w.rows().await.len(), 1);
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_listener_acknowledges_test_events_and_ignores_removals() {
    let Some(mut w) = world(memory()).await else {
        return;
    };
    let key = w.key("removed.csv");
    w.put(
        &key,
        &format!("{HEADER}ch_1,payment,1.00,usd,2026-07-01\n"),
        &[],
    )
    .await;
    let test_event = ForeignMessage::new(
        json!({"Service": "Amazon S3", "Event": "s3:TestEvent", "Bucket": "angela-ledgers"})
            .to_string(),
        "msg-0",
        1,
    );
    w.handle(test_event)
        .await
        .expect("a test event is acknowledged");
    w.handle(notification("ObjectRemoved:Delete", &key))
        .await
        .expect("a removal is acknowledged");
    assert!(w.rows().await.is_empty());
    assert!(w.record(&key).await.is_none());
    w.done().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_listener_hands_back_a_message_that_is_no_s3_notification() {
    let Some(w) = world(memory()).await else {
        return;
    };
    let refused = w
        .handle(ForeignMessage::new(r#"{"hello": "world"}"#, "msg-9", 1))
        .await;
    assert!(
        refused.is_err(),
        "left on the queue for its dead-letter queue"
    );
    let refused = w.handle(ForeignMessage::new("not json", "msg-10", 1)).await;
    assert!(refused.is_err());
    w.done().await;
}
