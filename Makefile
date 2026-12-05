# angela-server: local dev commands.
# Postgres comes from the Supabase CLI's own Docker stack; docker-compose brings
# up the AWS emulator (SQS + S3) and the two Rust binaries. `make up` runs it all.

.PHONY: help install db-start db-reset db-stop up down logs api worker test lint fmt typecheck seed-webhook import-ledger reconcile-once report-once web seed-users

help:
	@echo "Targets:"
	@echo "  install         pnpm install (dashboard + sst)"
	@echo "  db-start        supabase start (Postgres/Auth/Studio in Docker)"
	@echo "  db-reset        apply migrations + seed.sql to the local DB"
	@echo "  up              db-start + docker compose up --build (whole stack)"
	@echo "  down            stop docker-compose services"
	@echo "  api / worker    run one binary on the HOST with cargo (needs the emulator: docker compose up -d aws aws-init)"
	@echo "  test            cargo test (DB tests need the local Postgres)"
	@echo "  lint            cargo clippy, warnings are errors"
	@echo "  seed-webhook    POST a sample Stripe event to the local API"
	@echo "  import-ledger   upload the sample ledger CSV; the worker imports it"
	@echo "  reconcile-once  run a reconcile sweep now"
	@echo "  report-once     build + deliver the daily report now (mock: PDFs in ./out)"
	@echo "  web             the dashboard (http://localhost:3002)"
	@echo "  seed-users      demo merchants + a reconcile pass"

install:
	pnpm install

db-start:
	supabase start

db-reset:
	supabase db reset

db-stop:
	supabase stop

up: db-start
	docker compose up --build

down:
	docker compose down

logs:
	docker compose logs -f

# Host runs read .env; point them at localhost instead of the compose hostnames.
HOST_ENV = NESTRS_ENV_PREFIX=ANGELA ANGELA_ENV=development \
	ANGELA_SEAORM__URL=postgres://postgres:postgres@localhost:54322/postgres?sslmode=disable \
	ANGELA_SQS__ENDPOINT=http://localhost:9324 ANGELA_SQS__REGION=us-east-1 \
	ANGELA_SQS__ACCESS_KEY_ID=test ANGELA_SQS__SECRET_ACCESS_KEY=test \
	ANGELA_STORAGE__URL=s3://angela-ledgers ANGELA_STORAGE__ENDPOINT=http://localhost:9324 \
	ANGELA_STORAGE__REGION=us-east-1 ANGELA_STORAGE__FORCE_PATH_STYLE=true \
	ANGELA_STORAGE__ACCESS_KEY=test ANGELA_STORAGE__SECRET_KEY=test

api:
	$(HOST_ENV) ANGELA_HTTP__PORT=8080 cargo run -p api

worker:
	$(HOST_ENV) ANGELA_HTTP__PORT=8081 ANGELA_APP__REPORT_OUT_DIR=out cargo run -p worker

test:
	cargo test --workspace

lint:
	cargo fmt --all -- --check
	cargo clippy --workspace --all-targets -- -D warnings

typecheck:
	pnpm -r typecheck

# Fire a sample charge.succeeded at the local API (development accepts it unsigned).
seed-webhook:
	curl -s -X POST http://localhost:8080/webhooks/stripe \
		-H "content-type: application/json" \
		--data-binary @fixtures/stripe-charge-succeeded.json | jq . || true

# Upload the sample ledger CSV; the bucket notifies the worker through SQS.
import-ledger:
	S3_ENDPOINT=http://localhost:9324 LEDGER_BUCKET=angela-ledgers AWS_REGION=us-east-1 \
	AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
	pnpm --filter @angela/web upload-ledger ../../fixtures/ledger-sample.csv

reconcile-once:
	docker compose run --rm worker reconcile-once

report-once:
	docker compose run --rm worker report-once

web:
	pnpm --filter @angela/web dev

seed-users:
	pnpm --filter @angela/web seed-demo
	docker compose run --rm worker reconcile-once
