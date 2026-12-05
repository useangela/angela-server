//! The background worker: normalization jobs, ledger imports from S3
//! notifications, the hourly reconcile sweep and the daily report.

use anyhow::Result;
use nest_rs::core::App;
use nest_rs::opentelemetry::OpenTelemetry;

mod module;

#[nest_rs::main]
async fn main() -> Result<()> {
    let _otel = OpenTelemetry::init()?;
    App::builder()
        .module::<module::WorkerModule>()
        .build()
        .await?
        .run()
        .await
}
