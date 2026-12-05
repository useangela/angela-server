//! The reconcile modules: the service, and the hourly schedule driving it.

use nest_rs::core::module;

use super::service::ReconcileService;
use super::tasks::ReconcileTasks;
use crate::common::mail::Mailer;

/// The reconcile service (and the mailer its notifications go out through).
#[module(providers = [ReconcileService, Mailer])]
pub struct ReconcileModule;

/// The hourly sweep; imported by the app that runs the schedule.
#[module(imports = [ReconcileModule], providers = [ReconcileTasks])]
pub struct ReconcileScheduleModule;
