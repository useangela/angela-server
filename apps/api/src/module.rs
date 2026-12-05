use nest_rs::core::module;
use nest_rs::health::HealthModule;
use nest_rs::seaorm::SeaOrmDatabaseModule;
use nest_rs::sqs::SqsQueueModule;

use features::ingest::IngestModule;
use features::webhook::WebhookModule;

/// The HTTP edge. A webhook's normalize job is pushed inside the request's
/// transaction, so it goes through the outbox and SQS sees it after commit.
#[module(
    imports = [
        SeaOrmDatabaseModule,
        SqsQueueModule,
        HealthModule,
        IngestModule,
        WebhookModule,
    ],
)]
pub struct ApiModule;
