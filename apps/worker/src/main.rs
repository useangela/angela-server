//! The background worker: normalization jobs, ledger imports from S3
//! notifications, the hourly reconcile sweep and the daily report. With a
//! command (`reconcile-once`, `report-once`) it runs that once and exits.

use anyhow::Result;
use nest_rs::core::App;
use nest_rs::opentelemetry::OpenTelemetry;

mod module;
mod once;

#[nest_rs::main]
async fn main() -> Result<()> {
    let _otel = OpenTelemetry::init()?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    if once::wants(&args) {
        // On a runtime worker thread: a main thread's stack (1 MiB on Windows)
        // is too small for the boot's futures in a debug build.
        return tokio::spawn(once::run(args)).await?;
    }
    App::builder()
        .module::<module::WorkerModule>()
        .build()
        .await?
        .run()
        .await
}
