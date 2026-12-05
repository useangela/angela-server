//! `incidents`.

use sea_orm::entity::prelude::*;
use super::enums::{IncidentSeverity, IncidentStatus, IncidentType};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "incidents")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: Uuid,
    pub workspace_id: Uuid,
    #[sea_orm(column_name = "type")]
    pub r#type: IncidentType,
    pub severity: IncidentSeverity,
    pub status: IncidentStatus,
    pub financial_event_id: Option<Uuid>,
    pub ledger_entry_id: Option<Uuid>,
    pub subject_external_id: Option<String>,
    pub evidence: Json,
    pub dedupe_key: String,
    pub first_run_id: Option<Uuid>,
    pub last_seen_run_id: Option<Uuid>,
    pub resolved_at: Option<DateTimeWithTimeZone>,
    pub created_at: DateTimeWithTimeZone,
    pub updated_at: DateTimeWithTimeZone,
    /// The Postgres enum `incident_disposition`, read and written as its text.
    #[sea_orm(select_as = "text", save_as = "incident_disposition")]
    pub disposition: String,
    pub disposed_by: Option<Uuid>,
    pub disposed_at: Option<DateTimeWithTimeZone>,
    pub disposition_note: Option<String>,
    pub environment: String,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
