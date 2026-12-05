//! `source_health`.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "source_health")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub environment: String,
    pub source: String,
    pub side: String,
    pub last_event_at: Option<DateTimeWithTimeZone>,
    pub typical_gap_seconds: Option<Decimal>,
    pub event_count: i32,
    pub status: String,
    pub silent_since: Option<DateTimeWithTimeZone>,
    pub notified_at: Option<DateTimeWithTimeZone>,
    pub resolved_at: Option<DateTimeWithTimeZone>,
    pub updated_at: DateTimeWithTimeZone,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
