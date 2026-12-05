//! The id a caller quotes when an event "vanished": one per request, handed back
//! in `x-request-id` and in every error body.
//!
//! Precedence: the caller's `x-request-id` (bounded, printable) → the trace id
//! NestRS runs the request under (W3C, continued from a trusted `traceparent`) →
//! a fresh UUID. Deterministic per request, so a guard and the handler that
//! follows it name the same id without sharing state.

use nest_rs::http::Request;

pub const HEADER: &str = "x-request-id";

pub fn request_id(req: &Request) -> String {
    request_id_from(req.headers().get(HEADER).and_then(|v| v.to_str().ok()))
}

/// [`request_id`] from the caller's header value, for a handler that read it
/// through a header DTO.
pub fn request_id_from(header: Option<&str>) -> String {
    header
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 128 && v.chars().all(|c| c.is_ascii_graphic()))
        .map(str::to_owned)
        .or_else(|| nest_rs::core::current_trace_id().map(|t| t.to_hex()))
        .unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string())
}
