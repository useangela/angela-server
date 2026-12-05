# angela-server — local dev commands.
# Supabase runs via its own CLI Docker stack; ElasticMQ + node runners via
# docker-compose. `make up` brings up everything.

.PHONY: help install db-start db-reset db-stop infra up down logs dev test typecheck seed-webhook import-ledger reconcile-once

help:
	@echo "Targets:"
	@echo "  install       pnpm install (host)"
	@echo "  db-start      supabase start (Postgres/Storage/Studio in Docker)"
	@echo "  db-reset      apply migrations + seed.sql to local DB"
	@echo "  up            db-start + docker compose up --build (whole stack)"
	@echo "  down          stop docker-compose services"
	@echo "  dev           run the two runners on the HOST via tsx (fast iteration)"
	@echo "  infra         just ElasticMQ (for host-based dev)"
	@echo "  seed-webhook  POST a sample Stripe event to the local webhook"
	@echo "  test          vitest"
	@echo "  typecheck     tsc across the workspace"

install:
	pnpm install

db-start:
	supabase start

db-reset:
	supabase db reset

db-stop:
	supabase stop

infra:
	docker compose up -d elasticmq

up: db-start
	docker compose up --build

down:
	docker compose down

logs:
	docker compose logs -f

# Host-based runners for fast iteration (needs `make db-start` + `make infra`).
dev:
	pnpm --filter @angela/webhook-ingest dev & \
	pnpm --filter @angela/normalize-event dev & \
	wait

test:
	pnpm test

typecheck:
	pnpm -r typecheck

# Fire a sample charge.succeeded at the local webhook (WEBHOOK_SKIP_SIGNATURE=true).
seed-webhook:
	curl -s -X POST http://localhost:3000/webhooks/stripe \
		-H "content-type: application/json" \
		--data-binary @fixtures/stripe-charge-succeeded.json | jq . || true

# Upload the sample ledger CSV to Storage and trigger ledger-import.
import-ledger:
	pnpm tsx scripts/upload-ledger.ts fixtures/ledger-sample.csv

# Run one reconciliation pass immediately (bypasses the cron).
reconcile-once:
	pnpm --filter @angela/reconcile once

# Run the read-only incidents dashboard (http://localhost:3002).
web:
	pnpm --filter @angela/web dev

# Seed demo merchants (login-able users + workspaces + sample incidents).
seed-users:
	pnpm tsx scripts/seed-demo.ts

# Generate + deliver the daily PDF report now (mock writes to services/daily-report/out/).
report-once:
	pnpm --filter @angela/daily-report once
