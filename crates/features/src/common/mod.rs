//! Domain primitives every feature shares: the error taxonomy the SDKs branch
//! on, API keys, money, environment tags and the reconcile dedupe keys.

pub mod config;
pub mod constants;
pub mod environment;
pub mod errors;
pub mod keys;
pub mod mail;
pub mod money;
pub mod request_id;

pub use errors::{AngelaError, Class, Context};
