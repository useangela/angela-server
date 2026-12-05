//! angela's backend on NestRS: the feature modules the `api` and `worker` apps
//! compose.
//!
//! - `ingest` — the SDK endpoints (`/v1/events`, `/v1/client-events`,
//!   `/v1/deploys`) behind API-key guards.
//! - `webhook` — Stripe webhooks: verify, persist the raw event, enqueue.
//! - `normalize` — the queue job turning a raw Stripe event into a canonical
//!   `financial_events` row.
//! - `ledger` — ledger CSV imports, driven by S3 notifications on SQS.
//! - `reconcile` — the hourly sweep: incidents, suspect deploys, source health.
//! - `report` — the daily PDF report.

pub const TARGET: &str = "angela";

pub mod common;
pub mod entities;
pub mod ingest;
pub mod ledger;
pub mod normalize;
pub mod reconcile;
pub mod report;
pub mod webhook;

#[cfg(test)]
mod testkit;
