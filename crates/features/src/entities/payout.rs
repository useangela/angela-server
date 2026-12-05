//! `payouts`.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "payouts")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub source: String,
    pub external_id: String,
    pub amount_minor: i64,
    pub currency: String,
    pub status: Option<String>,
    pub trace_id: Option<String>,
    pub arrival_at: Option<DateTimeWithTimeZone>,
    pub occurred_at: DateTimeWithTimeZone,
    pub raw_event_id: Option<Uuid>,
    pub created_at: DateTimeWithTimeZone,
    pub updated_at: DateTimeWithTimeZone,
    pub environment: String,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
