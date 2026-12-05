# syntax=docker/dockerfile:1.7
#
# angela's backend: one build, two images.
#
#   docker build --target api    -t angela-api .
#   docker build --target worker -t angela-worker .
#
# Both binaries come out of a single `cargo build`, so the two images always
# ship the same code. Every variable they read carries the ANGELA_ prefix
# (NESTRS_ENV_PREFIX below): see DEPLOY.md for the full list.

ARG RUST_VERSION=1.100

FROM rust:${RUST_VERSION}-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock clippy.toml ./
COPY apps/api apps/api
COPY apps/worker apps/worker
COPY crates crates
COPY fixtures fixtures
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p api -p worker \
 && mkdir -p /out /reports \
 && cp target/release/api target/release/worker /out/

# Distroless: glibc, CA certificates, a non-root user, nothing else. TLS is
# rustls throughout, so there is no OpenSSL to ship.
FROM gcr.io/distroless/cc-debian12:nonroot AS runtime
ENV NESTRS_ENV_PREFIX=ANGELA \
    ANGELA_HTTP__PORT=8080
EXPOSE 8080
USER nonroot

# The HTTP edge: /v1/events, /v1/client-events, /v1/deploys,
# /webhooks/stripe, and /health/{live,ready,startup}.
FROM runtime AS api
COPY --from=build /out/api /usr/local/bin/api
ENTRYPOINT ["/usr/local/bin/api"]

# The background worker: the normalize queue, ledger imports off S3
# notifications, the hourly reconcile and the daily report. It serves only
# /health/* on its port.
FROM runtime AS worker
COPY --from=build /out/worker /usr/local/bin/worker
# Mock-mode report PDFs (no Resend key). Owned by nonroot, so a named volume
# mounted here starts writable.
COPY --from=build --chown=65532:65532 /reports /reports
ENV ANGELA_APP__REPORT_OUT_DIR=/reports
ENTRYPOINT ["/usr/local/bin/worker"]
