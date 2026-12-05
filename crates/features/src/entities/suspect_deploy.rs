//! `suspect_deploys`.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "suspect_deploys")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub environment: String,
    pub deploy_id: Uuid,
    pub incident_type: String,
    pub before_rate: Decimal,
    pub after_rate: Decimal,
    pub incident_count: i32,
    pub impact: Json,
    pub detected_at: DateTimeWithTimeZone,
    pub notified_at: Option<DateTimeWithTimeZone>,
    pub status: String,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
