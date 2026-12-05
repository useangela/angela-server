//! The report modules: the service, and the daily schedule driving it.

use nest_rs::core::module;

use super::service::ReportService;
use super::tasks::ReportTasks;
use crate::reconcile::ReconcileModule;

/// The report service. Imports [`ReconcileModule`] for the mailer it provides.
#[module(imports = [ReconcileModule], providers = [ReportService])]
pub struct ReportModule;

/// The daily report; imported by the app that runs the schedule.
#[module(imports = [ReportModule], providers = [ReportTasks])]
pub struct ReportScheduleModule;
