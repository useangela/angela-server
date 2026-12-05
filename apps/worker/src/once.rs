//! One-shot commands, run in the worker image instead of waiting for the cron:
//!
//! ```text
//! worker reconcile-once                                   # sweep every workspace × environment now
//! worker reconcile-once <workspace> [environment] [key]   # one run (default env `test`)
//! worker report-once [workspace]                          # build + deliver the daily report now
//! ```
//!
//! Each boots only what it needs (the database and the one feature), runs on
//! the pool as the scheduled tick does, prints its result and exits.

use std::sync::Arc;

use anyhow::{Context, Result, bail};
use nest_rs::core::{App, module};
use nest_rs::database::{ExecutorScope, TransactionPolicy, UnitOfWork, UnitSpec, run_unit};
use nest_rs::seaorm::SeaOrmDatabaseModule;
use uuid::Uuid;

use features::common::AngelaError;
use features::reconcile::{ReconcileModule, ReconcileService};
use features::report::{ReportModule, ReportService};

const ONCE: nest_rs::core::operation_log::Unit =
    nest_rs::core::unit!("worker.once", target: "worker", kind: Internal);

#[module(imports = [SeaOrmDatabaseModule, ReconcileModule, ReportModule])]
struct OnceModule;

/// The command `args` names, if any: `None` means "run the worker".
pub fn wants(args: &[String]) -> bool {
    matches!(
        args.first().map(String::as_str),
        Some("reconcile-once" | "report-once")
    )
}

pub async fn run(args: Vec<String>) -> Result<()> {
    // Boxed: these futures are large, and a main thread's stack is not.
    let app = Box::pin(App::builder().module::<OnceModule>().build()).await?;
    Box::pin(app.init()).await?;
    let outcome = Box::pin(dispatch(&app, &args)).await;
    app.close().await;
    outcome
}

/// `body` in a unit on the pool, as the scheduled tick runs it.
async fn on_pool<T: Send>(
    uow: &Arc<dyn UnitOfWork>,
    body: impl Future<Output = Result<T, AngelaError>> + Send,
) -> Result<T, AngelaError> {
    run_unit(
        Some(uow),
        UnitSpec::new(ONCE, ExecutorScope::Job, TransactionPolicy::Pool),
        body,
        Result::is_ok,
        |why| Err(AngelaError::internal("unit_unhonoured", why.to_string())),
    )
    .await
}

#[expect(
    clippy::print_stdout,
    reason = "a one-shot command's result is its output"
)]
async fn dispatch(app: &App, args: &[String]) -> Result<()> {
    let container = app.container();
    let uow = container
        .get_dyn::<dyn UnitOfWork>()
        .context("no unit of work is bound")?;
    match args.first().map(String::as_str) {
        Some("reconcile-once") => {
            let svc: Arc<ReconcileService> = container.get().context("ReconcileService")?;
            match args.get(1) {
                None => {
                    // A fresh key, so a manual sweep never collides with the
                    // hourly tick's.
                    let key = format!("manual-{}", chrono::Utc::now().timestamp());
                    let results = on_pool(&uow, async {
                        svc.sweep(Some(&key)).await.map(|r| format!("{r:#?}"))
                    })
                    .await?;
                    println!("{results}");
                }
                Some(ws) => {
                    let ws = Uuid::parse_str(ws).context("<workspace> is not a UUID")?;
                    let env = args.get(2).map(String::as_str);
                    let key = args.get(3).map(String::as_str);
                    let result = on_pool(&uow, async {
                        svc.run_once(Some(ws), env, key)
                            .await
                            .map(|r| format!("{r:#?}"))
                    })
                    .await?;
                    println!("{result}");
                }
            }
        }
        Some("report-once") => {
            let svc: Arc<ReportService> = container.get().context("ReportService")?;
            let ws = args
                .get(1)
                .map(|w| Uuid::parse_str(w).context("<workspace> is not a UUID"))
                .transpose()?;
            let results =
                on_pool(&uow, async { svc.run(ws).await.map(|r| format!("{r:#?}")) }).await?;
            println!("{results}");
        }
        other => bail!("unknown command {other:?}: reconcile-once | report-once"),
    }
    Ok(())
}
