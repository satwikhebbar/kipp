#!/usr/bin/env bash
set -euo pipefail

pnpm run deploy:check
# Confirm both remote databases exist before either database is mutated.
CI=1 pnpm exec wrangler d1 info MEAL_PLANNING_DB --config wrangler.prod.toml --json >/dev/null
CI=1 pnpm exec wrangler d1 info APP_DB --config wrangler.prod.toml --json >/dev/null
CI=1 pnpm exec wrangler d1 migrations apply MEAL_PLANNING_DB --remote --config wrangler.prod.toml
CI=1 pnpm exec wrangler d1 migrations apply APP_DB --remote --config wrangler.prod.toml
pnpm exec wrangler deploy --config wrangler.prod.toml

echo 'Verify Cloudflare Dashboard → Observability → Redact query string is enabled.'
