//! `financial_events`.

use sea_orm::entity::prelude::*;
use super::enums::{FinancialEventStatus, FinancialEventType};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "financial_events")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub source: String,
    pub event_type: FinancialEventType,
    pub external_id: String,
    pub parent_external_id: Option<String>,
    pub amount_minor: i64,
    pub currency: String,
    pub status: FinancialEventStatus,
    pub occurred_at: DateTimeWithTimeZone,
    pub reconciled_at: Option<DateTimeWithTimeZone>,
    pub raw_event_id: Option<Uuid>,
    pub created_at: DateTimeWithTimeZone,
    pub updated_at: DateTimeWithTimeZone,
    pub fee_minor: Option<i64>,
    pub trace_id: Option<String>,
    pub payout_id: Option<String>,
    pub environment: String,
    pub subscription_id: Option<String>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
