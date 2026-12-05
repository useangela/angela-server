//! The HTTP edge: SDK ingest, Stripe webhooks, health.

use anyhow::Result;
use nest_rs::core::App;
use nest_rs::opentelemetry::OpenTelemetry;

mod module;

#[nest_rs::main]
async fn main() -> Result<()> {
    let _otel = OpenTelemetry::init()?;
    App::builder()
        .module::<module::ApiModule>()
        .build()
        .await?
        .run()
        .await
}
