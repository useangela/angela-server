use nest_rs::core::module;
use nest_rs::health::HealthModule;
use nest_rs::seaorm::{SeaOrmDatabaseModule, SeaOrmScheduleModule};
use nest_rs::sqs::SqsQueueModule;

use features::ledger::LedgerSqsModule;
use features::normalize::NormalizeQueueModule;
use features::reconcile::ReconcileScheduleModule;
use features::report::ReportScheduleModule;

/// The background worker: normalize jobs, ledger imports off S3
/// notifications, and the scheduled sweeps — each fired once per occurrence
/// across replicas, claimed in Postgres.
#[module(
    imports = [
        SeaOrmDatabaseModule,
        SeaOrmScheduleModule,
        SqsQueueModule,
        HealthModule,
        NormalizeQueueModule,
        LedgerSqsModule,
        ReconcileScheduleModule,
        ReportScheduleModule,
    ],
)]
pub struct WorkerModule;
