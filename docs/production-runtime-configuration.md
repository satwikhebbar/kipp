# Production runtime configuration

`wrangler.prod.toml` is the version-controlled source of truth for production
deployment structure: bindings, Durable Object lifecycle declarations,
workflows, triggers, compatibility settings, and observability. It has
`keep_vars = true` and no `[vars]` block.

Cloudflare Dashboard is the source of truth for production runtime values and
secrets. Deploying Kipp must preserve that set; do not copy values into the
production TOML. The full value-free contract is
[`config/runtime-variables.json`](../config/runtime-variables.json).

Set **Observability → Redact query string** to enabled in Cloudflare Dashboard.
Wrangler does not currently support that setting in its TOML schema, so verify
it after every live upload. This prevents OAuth callback query parameters from
being retained in Workers logs or traces.

`DATA_REPO_BRANCH` is retained as an additional provisioned variable while it
is unused by the current runtime; it remains in the contract so a deployment
does not accidentally remove it.

## Adding or changing runtime configuration

1. Add the field to `Env` in `src/core/types.ts` and use it in the feature.
2. Add the variable to `config/runtime-variables.json`, classifying it as
   `text` or `secret`, and stating whether production and local development
   require it.
3. Configure its real value locally (`wrangler.local.toml` for text or
   `.dev.vars` for secrets) and in the Cloudflare Dashboard for production.
4. If the change adds a Durable Object, workflow, or cron, update the tracked
   `wrangler.prod.toml` in the same change. Durable Object migrations are
   append-only: retain every prior migration tag.
5. Provision each production D1 database and set its real database ID in
   `wrangler.prod.toml`. Run `pnpm deploy:check`; it rejects missing, malformed
   and placeholder IDs, validates the runtime-variable contract, blocks unsafe
   production TOML changes, and performs a Wrangler dry-run.

`pnpm run deploy` runs `deploy:check`, confirms both remote D1 databases exist
with read-only `wrangler d1 info` calls, applies only pending migrations to
`MEAL_PLANNING_DB` and `APP_DB` with `--remote`, then uploads the Worker. The
preflight checks both databases before either migration; a missing or
unreachable database stops the operation before stored data is changed. A
migration failure stops the upload. `deploy:check` does not connect to or mutate
production databases. Never
put a secret in the production TOML, repository, test fixtures, or logs.

## Notes through Buffer

The structural manifest already declares `NOTES_WORKFLOW` (`NotesWorkflow`) and
`BUFFER_PUBLICATIONS` (`BufferPublicationDO`) with append-only SQLite migration
`v4`. The final verification phase adds no binding, runtime variable or migration.
Do not remove the publication objects or their evidence to retry a submission.

Buffer setup needs `BUFFER_CLIENT_ID`, `BUFFER_CLIENT_SECRET` and
`BUFFER_REDIRECT_ORIGIN`; the selected channel is stored in the protected Kipp
profile. `APP_DB` is a separate shared application database; provision it and
set its ID in the production manifest before an authorized rollout.
Notes uses the existing `OPENROUTER_API_KEY` and token-encryption configuration.
`PROMPT_NOTES_PATH` is optional; the fallback prompt still needs editorial review.
These optional feature variables remain registered even when Buffer is unused.
Provision actual values in Dashboard and local development separately; a dry-run
cannot establish that they exist or that the Buffer account has permission.
See [setup, recovery and release prerequisites](buffer-setup.md#release-prerequisites)
before enabling the workflow for real submissions.

## Version-cost migration rollout

Migration 0006 is expand-only: `cost_usd` and `cost_status` become authoritative
for the new Worker, while the old cost columns remain available to the previous
Worker and in-flight workflows. Compatibility triggers translate late writes
from the old schema into the new cost fields. New Worker writes use only the
unified fields.

After this Worker is deployed, verify that the previous Worker version and all
workflows executing its code have drained before preparing a separate release
that drops both `meal_plan_version_legacy_cost_*` triggers and the three retired
columns (`decisions_cost_usd`, `usage_reported_cost_usd`, and
`usage_reported_cost_status`). Do not include that contraction migration in the
same release: deployment applies every pending migration before uploading code.
