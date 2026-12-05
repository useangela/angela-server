//! `ledger_entries`.

use sea_orm::entity::prelude::*;
use super::enums::{LedgerEntryType};

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "ledger_entries")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub external_ref: String,
    pub entry_type: LedgerEntryType,
    pub amount_minor: i64,
    pub currency: String,
    pub occurred_at: DateTimeWithTimeZone,
    pub import_batch_id: Option<Uuid>,
    pub source_filename: Option<String>,
    pub source_row_num: Option<i32>,
    pub created_at: DateTimeWithTimeZone,
    pub updated_at: DateTimeWithTimeZone,
    pub trace_id: Option<String>,
    pub environment: String,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
