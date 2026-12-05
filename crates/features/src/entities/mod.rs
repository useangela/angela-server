//! SeaORM entities over the Supabase schema (`supabase/migrations`), which stays
//! the source of truth: these mirror it, they never migrate it.

pub mod api_key;
pub mod auth_user;
pub mod client_event;
pub mod deploy;
pub mod enums;
pub mod financial_event;
pub mod incident;
pub mod ledger_entry;
pub mod ledger_import;
pub mod notification_pref;
pub mod payout;
pub mod raw_event;
pub mod reconciliation_run;
pub mod source_health;
pub mod subscription;
pub mod suspect_deploy;
pub mod workspace;
pub mod workspace_environment;

pub use enums::*;
