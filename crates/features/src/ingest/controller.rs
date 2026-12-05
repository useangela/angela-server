//! The SDK edge: `/v1/events`, `/v1/client-events`, `/v1/deploys`. The key
//! is checked by the service rather than a guard so every refusal carries
//! angela's own error body and the request's id; CORS (the browser SDK posts
//! client events) is the HTTP edge's, configured by `<PREFIX>_HTTP__CORS_*`.

use std::sync::Arc;

use nest_rs::core::input;
use nest_rs::http::{
    Header, HeaderName, HeaderValue, RawBody, Response, StatusCode, controller, routes,
};

use super::service::{IngestService, Reply};
use crate::common::request_id::{HEADER, request_id_from};

/// The headers an ingest request is read by.
#[input]
#[derive(Debug, Clone)]
pub struct IngestHeaders {
    #[serde(rename = "authorization")]
    pub authorization: Option<String>,
    #[serde(rename = "x-request-id")]
    pub request_id: Option<String>,
}

/// A JSON reply carrying the id a customer quotes when an event "vanished".
pub fn respond(reply: Reply, request_id: &str) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR))
        .content_type(HeaderValue::from_static("application/json"));
    if let Ok(id) = HeaderValue::from_str(request_id) {
        builder = builder.header(HeaderName::from_static(HEADER), id);
    }
    builder.body(reply.body.to_string())
}

#[controller(path = "/v1")]
pub struct IngestController {
    #[inject]
    svc: Arc<IngestService>,
}

#[routes]
impl IngestController {
    /// SDK processor and ledger events under a secret key: 200 when every
    /// event was accepted, 207 with per-event results otherwise, 503 when a
    /// retryable failure means the whole batch must be retried.
    #[post("/events")]
    #[public]
    async fn events(&self, headers: Header<IngestHeaders>, RawBody(body): RawBody) -> Response {
        let h = headers.into_inner();
        let id = request_id_from(h.request_id.as_deref());
        respond(
            self.svc
                .ingest(h.authorization.as_deref(), &body, &id)
                .await,
            &id,
        )
    }

    /// Browser breadcrumbs under a publishable key.
    #[post("/client-events")]
    #[public]
    async fn client_events(
        &self,
        headers: Header<IngestHeaders>,
        RawBody(body): RawBody,
    ) -> Response {
        let h = headers.into_inner();
        let id = request_id_from(h.request_id.as_deref());
        respond(
            self.svc
                .client_events(h.authorization.as_deref(), &body, &id)
                .await,
            &id,
        )
    }

    /// A deploy marker under a secret key.
    #[post("/deploys")]
    #[public]
    async fn deploys(&self, headers: Header<IngestHeaders>, RawBody(body): RawBody) -> Response {
        let h = headers.into_inner();
        let id = request_id_from(h.request_id.as_deref());
        respond(
            self.svc
                .deploy(h.authorization.as_deref(), &body, &id)
                .await,
            &id,
        )
    }
}
