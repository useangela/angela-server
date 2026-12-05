//! Ledger CSV imports. An upload to the ledger bucket raises an S3
//! `ObjectCreated` notification on the `ledger-uploads` SQS queue; the worker's
//! listener imports the object. Each message runs in its own transaction, so
//! the rows and the import record commit together or not at all.

pub mod parse;

#[cfg(test)]
mod import_tests;

use std::sync::Arc;

use chrono::Utc;
use nest_rs::core::{injectable, module};
use nest_rs::seaorm::Repo;
use nest_rs::sqs::{ForeignMessage, S3EventNotification, SqsListener, SqsListenerModule};
use nest_rs::storage::{Storage, StorageModule};
use sea_orm::ActiveValue::Set;
use uuid::Uuid;

use crate::common::config::AngelaConfig;
use crate::common::environment::clean_environment_str;
use crate::common::{AngelaError, Context};
use crate::entities::{ledger_entry, ledger_import};
use parse::{ParseResult, RowError, parse_ledger_csv};

/// What one import did.
#[derive(Debug)]
pub enum ImportOutcome {
    Imported {
        batch_id: Uuid,
        inserted: usize,
        errors: Vec<RowError>,
    },
    /// This object was already imported at this version (a redelivered
    /// notification): nothing written.
    AlreadyImported,
    /// The object is gone (deleted before the notification was handled).
    Missing,
}

#[injectable]
pub struct LedgerImportService {
    #[inject]
    config: Arc<AngelaConfig>,
    #[inject]
    storage: Arc<Storage>,
}

fn transient<E: std::error::Error + 'static>(what: &'static str, err: &E) -> AngelaError {
    AngelaError::transient(
        "storage_error",
        format!("{what}: {}", nest_rs::core::error_message(err)),
    )
}

impl LedgerImportService {
    pub async fn import(&self, key: &str) -> Result<ImportOutcome, AngelaError> {
        let started = std::time::Instant::now();
        let Some(meta) = self
            .storage
            .head(key)
            .await
            .map_err(|e| transient("head object", &e))?
        else {
            tracing::warn!(target: crate::TARGET, key, "ledger object is gone; nothing to import");
            return Ok(ImportOutcome::Missing);
        };
        let etag = meta.etag.clone().unwrap_or_default();
        let previous = Repo::<ledger_import::Entity>::unscoped_by_id(key.to_owned())
            .one()
            .await
            .map_err(|e| AngelaError::from_repo(&e, &Context::new()))?;
        if previous.is_some_and(|p| !etag.is_empty() && p.etag == etag) {
            tracing::info!(target: crate::TARGET, code = "dedup_hit", key, "ledger object already imported at this version");
            return Ok(ImportOutcome::AlreadyImported);
        }

        // The uploader tags the file through object metadata (x-amz-meta-*):
        //   - environment: an untagged upload is production, so a live charge
        //     reconciles against a plain ledger drop out of the box;
        //   - workspace-id: the uploading workspace, else the deployment's own.
        let environment = meta
            .user_metadata
            .get("environment")
            .and_then(|e| clean_environment_str(e))
            .unwrap_or_else(|| "production".to_owned());
        let workspace_id = meta
            .user_metadata
            .get("workspace-id")
            .and_then(|w| Uuid::parse_str(w).ok())
            .unwrap_or(self.config.workspace_id);
        let filename = key.rsplit('/').next().unwrap_or(key).to_owned();

        let bytes = self
            .storage
            .get_bytes(key)
            .await
            .map_err(|e| transient("get object", &e))?;
        let text = String::from_utf8_lossy(&bytes);
        let ParseResult { rows, errors } = parse_ledger_csv(&text);
        let batch_id = Uuid::new_v4();
        let context = crate::ctx! {
            "workspace_id" => workspace_id.to_string(),
            "table" => "ledger_entries",
            "batch_id" => batch_id.to_string(),
            "filename" => filename.as_str(),
            "rows" => rows.len(),
        };

        // Idempotent per (workspace, filename, row, environment): re-importing
        // a file overwrites its slots instead of duplicating them.
        for r in &rows {
            Repo::<ledger_entry::Entity>::upsert_unscoped(
                ledger_entry::ActiveModel {
                    workspace_id: Set(workspace_id),
                    environment: Set(environment.clone()),
                    external_ref: Set(r.external_ref.clone()),
                    entry_type: Set(r.entry_type),
                    amount_minor: Set(r.amount_minor),
                    currency: Set(r.currency.clone()),
                    occurred_at: Set(r.occurred_at),
                    import_batch_id: Set(Some(batch_id)),
                    source_filename: Set(Some(filename.clone())),
                    source_row_num: Set(Some(r.source_row_num)),
                    ..Default::default()
                },
                [
                    ledger_entry::Column::WorkspaceId,
                    ledger_entry::Column::SourceFilename,
                    ledger_entry::Column::SourceRowNum,
                    ledger_entry::Column::Environment,
                ],
            )
            .await
            .map_err(|e| AngelaError::from_repo(&e, &context))?;
        }

        let count = |n: usize| i32::try_from(n).unwrap_or(i32::MAX);
        Repo::<ledger_import::Entity>::upsert_unscoped(
            ledger_import::ActiveModel {
                object_key: Set(key.to_owned()),
                etag: Set(etag),
                workspace_id: Set(workspace_id),
                environment: Set(environment.clone()),
                batch_id: Set(batch_id),
                inserted: Set(count(rows.len())),
                rejected: Set(count(errors.len())),
                imported_at: Set(Utc::now().fixed_offset()),
            },
            [ledger_import::Column::ObjectKey],
        )
        .await
        .map_err(|e| AngelaError::from_repo(&e, &context))?;

        // A rejected row is a ledger line that will never match: one line each.
        for e in &errors {
            tracing::warn!(target: crate::TARGET, code = "invalid_ledger_row", %batch_id, filename, row = e.row, reason = e.reason, "ledger row rejected");
        }
        tracing::info!(
            target: crate::TARGET,
            %workspace_id, environment, %batch_id, filename,
            inserted = rows.len(), rejected = errors.len(),
            duration_ms = started.elapsed().as_millis(),
            "ledger import complete",
        );
        Ok(ImportOutcome::Imported {
            batch_id,
            inserted: rows.len(),
            errors,
        })
    }
}

/// Consumes S3 notifications for the ledger bucket.
#[injectable]
pub struct LedgerUploadsListener {
    #[inject]
    ledger: Arc<LedgerImportService>,
}

impl SqsListener for LedgerUploadsListener {
    const QUEUE: &'static str = "ledger-uploads";

    async fn handle(&self, message: ForeignMessage) -> anyhow::Result<()> {
        let S3EventNotification::Records(records) = S3EventNotification::parse(&message)? else {
            return Ok(()); // s3:TestEvent, sent when the notification is configured
        };
        for record in records
            .iter()
            .filter(|r| r.event_name.starts_with("ObjectCreated"))
        {
            self.ledger
                .import(&record.key)
                .await
                .map_err(anyhow::Error::new)?;
        }
        Ok(())
    }
}

/// The import service and its storage.
#[module(imports = [StorageModule], providers = [LedgerImportService])]
pub struct LedgerModule;

/// The worker's listener on `ledger-uploads`.
#[module(
    imports = [LedgerModule, SqsListenerModule<LedgerUploadsListener>],
    providers = [LedgerUploadsListener],
)]
pub struct LedgerSqsModule;
