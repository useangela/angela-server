# Shared image for the node "shim" runners (webhook-ingest, normalize-event,
# reconcile, ledger-import). Deps are installed IN the image (linux-correct) so
# there's no host/container node_modules clash. The compose service picks which
# runner to start via `command:`. Rebuild after code changes: `docker compose up --build`.
FROM node:20-bookworm-slim

RUN corepack enable
WORKDIR /app

# Install workspace deps first (cached layer). Copy every package manifest so
# pnpm can resolve the workspace graph.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml* ./
COPY packages/shared/package.json packages/shared/
COPY services/webhook-ingest/package.json services/webhook-ingest/
COPY services/normalize-event/package.json services/normalize-event/
COPY services/reconcile/package.json services/reconcile/
COPY services/ledger-import/package.json services/ledger-import/
COPY services/daily-report/package.json services/daily-report/
COPY services/ingest/package.json services/ingest/
RUN pnpm install

# Then the source.
COPY . .

# Overridden per-service in docker-compose.yml.
CMD ["pnpm", "--filter", "@angela/webhook-ingest", "start"]
