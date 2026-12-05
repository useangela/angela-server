//! The hourly reconcile tick.

use std::sync::Arc;

use anyhow::Result;
use nest_rs::core::injectable;
use nest_rs::schedule::{CronExpression, scheduled};

use super::service::ReconcileService;

#[injectable]
pub struct ReconcileTasks {
    #[inject]
    svc: Arc<ReconcileService>,
}

#[scheduled]
impl ReconcileTasks {
    /// The TS cron's `rate(1 hour)`, at the top of each UTC hour, on one
    /// replica. It passes no trigger key, so each tick keeps its own hour
    /// bucket. On the pool (`transactional = false`): each run is a
    /// transaction of its own, committed as it ends, as each TS run's writes
    /// were — a sweep is never one transaction held across every workspace.
    #[cron(
        CronExpression::EVERY_HOUR,
        replicas = "one",
        transactional = false,
        tz = "UTC"
    )]
    async fn sweep(&self) -> Result<()> {
        self.svc.sweep(None).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::any::TypeId;

    use nest_rs::schedule::{Replicas, ScheduledMethod};

    use super::ReconcileTasks;

    #[test]
    fn the_sweep_fires_once_per_hour_across_replicas_on_the_pool() {
        let sweep = nest_rs::core::inventory::iter::<ScheduledMethod>()
            .find(|m| m.host_type_id() == TypeId::of::<ReconcileTasks>() && m.method() == "sweep");
        let Some(sweep) = sweep else {
            panic!("the sweep is registered");
        };
        assert_eq!(sweep.replicas(), Replicas::One);
        assert_eq!(
            sweep.transaction(),
            nest_rs::database::TransactionPolicy::Pool
        );
    }
}
