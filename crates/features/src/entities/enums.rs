//! The Postgres enum types of `supabase/migrations`, one Rust enum each, so a
//! value the schema has never heard of is refused before it reaches SQL.

use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, EnumIter, DeriveActiveEnum, Serialize, Deserialize,
)]
#[sea_orm(
    rs_type = "String",
    db_type = "Enum",
    enum_name = "financial_event_type"
)]
#[serde(rename_all = "snake_case")]
pub enum FinancialEventType {
    #[sea_orm(string_value = "payment")]
    Payment,
    #[sea_orm(string_value = "refund")]
    Refund,
    #[sea_orm(string_value = "dispute")]
    Dispute,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, EnumIter, DeriveActiveEnum, Serialize, Deserialize,
)]
#[sea_orm(rs_type = "String", db_type = "Enum", enum_name = "ledger_entry_type")]
#[serde(rename_all = "snake_case")]
pub enum LedgerEntryType {
    #[sea_orm(string_value = "payment")]
    Payment,
    #[sea_orm(string_value = "refund")]
    Refund,
    #[sea_orm(string_value = "dispute")]
    Dispute,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, EnumIter, DeriveActiveEnum, Serialize, Deserialize,
)]
#[sea_orm(
    rs_type = "String",
    db_type = "Enum",
    enum_name = "financial_event_status"
)]
#[serde(rename_all = "snake_case")]
pub enum FinancialEventStatus {
    #[sea_orm(string_value = "pending")]
    Pending,
    #[sea_orm(string_value = "succeeded")]
    Succeeded,
    #[sea_orm(string_value = "failed")]
    Failed,
    #[sea_orm(string_value = "refunded")]
    Refunded,
    #[sea_orm(string_value = "partially_refunded")]
    PartiallyRefunded,
    #[sea_orm(string_value = "canceled")]
    Canceled,
    #[sea_orm(string_value = "needs_response")]
    NeedsResponse,
    #[sea_orm(string_value = "under_review")]
    UnderReview,
    #[sea_orm(string_value = "won")]
    Won,
    #[sea_orm(string_value = "lost")]
    Lost,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, EnumIter, DeriveActiveEnum, Serialize, Deserialize,
)]
#[sea_orm(rs_type = "String", db_type = "Enum", enum_name = "incident_type")]
#[serde(rename_all = "snake_case")]
pub enum IncidentType {
    #[sea_orm(string_value = "payment_missing_ledger")]
    PaymentMissingLedger,
    #[sea_orm(string_value = "duplicate_ledger")]
    DuplicateLedger,
    #[sea_orm(string_value = "missing_refund")]
    MissingRefund,
    #[sea_orm(string_value = "amount_mismatch")]
    AmountMismatch,
    #[sea_orm(string_value = "currency_mismatch")]
    CurrencyMismatch,
    #[sea_orm(string_value = "missing_dispute")]
    MissingDispute,
    #[sea_orm(string_value = "missing_subscription_charge")]
    MissingSubscriptionCharge,
}

#[derive(
    Debug,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Hash,
    PartialOrd,
    Ord,
    EnumIter,
    DeriveActiveEnum,
    Serialize,
    Deserialize,
)]
#[sea_orm(rs_type = "String", db_type = "Enum", enum_name = "incident_severity")]
#[serde(rename_all = "snake_case")]
pub enum IncidentSeverity {
    #[sea_orm(string_value = "low")]
    Low,
    #[sea_orm(string_value = "medium")]
    Medium,
    #[sea_orm(string_value = "high")]
    High,
    #[sea_orm(string_value = "critical")]
    Critical,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, EnumIter, DeriveActiveEnum, Serialize, Deserialize,
)]
#[sea_orm(rs_type = "String", db_type = "Enum", enum_name = "incident_status")]
#[serde(rename_all = "snake_case")]
pub enum IncidentStatus {
    #[sea_orm(string_value = "open")]
    Open,
    #[sea_orm(string_value = "resolved")]
    Resolved,
    #[sea_orm(string_value = "reopened")]
    Reopened,
    #[sea_orm(string_value = "ignored")]
    Ignored,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, EnumIter, DeriveActiveEnum, Serialize, Deserialize,
)]
#[sea_orm(
    rs_type = "String",
    db_type = "Enum",
    enum_name = "reconciliation_run_status"
)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    #[sea_orm(string_value = "running")]
    Running,
    #[sea_orm(string_value = "succeeded")]
    Succeeded,
    #[sea_orm(string_value = "failed")]
    Failed,
}

macro_rules! names {
    ($ty:ty { $($v:ident = $s:literal),* $(,)? }) => {
        impl $ty {
            /// The label the schema stores.
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$v => $s),* }
            }
            /// The variant whose label is `s`, if the schema knows it.
            pub fn parse(s: &str) -> Option<Self> {
                match s { $($s => Some(Self::$v),)* _ => None }
            }
        }
    };
}

names!(FinancialEventType { Payment = "payment", Refund = "refund", Dispute = "dispute" });
names!(LedgerEntryType { Payment = "payment", Refund = "refund", Dispute = "dispute" });
names!(FinancialEventStatus {
    Pending = "pending", Succeeded = "succeeded", Failed = "failed", Refunded = "refunded",
    PartiallyRefunded = "partially_refunded", Canceled = "canceled",
    NeedsResponse = "needs_response", UnderReview = "under_review", Won = "won", Lost = "lost",
});
names!(IncidentType {
    PaymentMissingLedger = "payment_missing_ledger", DuplicateLedger = "duplicate_ledger",
    MissingRefund = "missing_refund", AmountMismatch = "amount_mismatch",
    CurrencyMismatch = "currency_mismatch", MissingDispute = "missing_dispute",
    MissingSubscriptionCharge = "missing_subscription_charge",
});
names!(IncidentSeverity { Low = "low", Medium = "medium", High = "high", Critical = "critical" });
names!(IncidentStatus { Open = "open", Resolved = "resolved", Reopened = "reopened", Ignored = "ignored" });
