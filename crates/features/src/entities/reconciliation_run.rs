//! `reconciliation_runs`.

use sea_orm::entity::prelude::*;
use super::enums::{RunStatus};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "reconciliation_runs")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub status: RunStatus,
    pub window_start: Option<DateTimeWithTimeZone>,
    pub window_end: Option<DateTimeWithTimeZone>,
    pub started_at: DateTimeWithTimeZone,
    pub finished_at: Option<DateTimeWithTimeZone>,
    pub financial_events_scanned: i32,
    pub ledger_entries_scanned: i32,
    pub incidents_created: i32,
    pub incidents_reopened: i32,
    pub incidents_resolved: i32,
    pub error_message: Option<String>,
    pub trigger_key: Option<String>,
    pub created_at: DateTimeWithTimeZone,
    pub updated_at: DateTimeWithTimeZone,
    pub environment: Option<String>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
