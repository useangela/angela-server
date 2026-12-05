//! SDK ingest: processor/ledger events, browser breadcrumbs, deploy markers.

mod controller;
mod service;
pub mod validate;

#[cfg(test)]
mod http_tests;

pub use controller::{IngestController, IngestHeaders, respond};
pub use service::{IngestService, Principal, Reply};

use nest_rs::core::module;

/// The ingest routes; the API imports it.
#[module(providers = [IngestService, IngestController])]
pub struct IngestModule;
