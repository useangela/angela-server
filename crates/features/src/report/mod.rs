//! The daily PDF report.

pub mod data;
pub mod module;
pub mod pdf;
pub mod service;
pub mod tasks;

pub use module::{ReportModule, ReportScheduleModule};
pub use service::{DailyReportResult, ReportService};
pub use tasks::ReportTasks;
