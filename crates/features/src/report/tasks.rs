//! The daily report tick.

use std::sync::Arc;

use anyhow::Result;
use nest_rs::core::injectable;
use nest_rs::schedule::scheduled;

use super::service::ReportService;

#[injectable]
pub struct ReportTasks {
    #[inject]
    svc: Arc<ReportService>,
}

#[scheduled]
impl ReportTasks {
    /// The TS cron's `cron(0 8 * * ? *)`: 08:00 UTC daily, on one replica, for
    /// every active workspace. It writes nothing, so it holds no transaction
    /// while it renders and mails.
    #[cron("0 0 8 * * *", replicas = "one", transactional = false, tz = "UTC")]
    async fn daily_report(&self) -> Result<()> {
        self.svc.run(None).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::any::TypeId;

    use nest_rs::schedule::{Replicas, ScheduledMethod};

    use super::ReportTasks;

    #[test]
    fn the_report_fires_once_a_day_across_replicas() {
        let task = nest_rs::core::inventory::iter::<ScheduledMethod>().find(|m| {
            m.host_type_id() == TypeId::of::<ReportTasks>() && m.method() == "daily_report"
        });
        let Some(task) = task else {
            panic!("the daily report is registered");
        };
        assert_eq!(task.replicas(), Replicas::One);
    }
}
