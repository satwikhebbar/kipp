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

## Shared profile

`APP_DB` is the shared application D1 database, separate from
`MEAL_PLANNING_DB`. Its singleton `user_profile` row stores the deployment
owner's numeric Telegram bot and user IDs, versioned LinkedIn and Buffer
destinations, timezone, and versioned Substack RSS and Notion Ideas sources.
Missing optional destination/source objects may be omitted. A null timezone
preserves existing defaults. OAuth credentials remain in runtime secrets or
the encrypted token vault; household preferences remain in
`MEAL_PLANNING_DB`.

The create-only POST body has this shape; omit optional destination/source
objects that are not configured:

```json
{
  "operation": "migrate",
  "telegramBotId": "<numeric bot ID>",
  "telegramUserId": "<numeric allowed owner ID>",
  "destinations": {
    "version": 1,
    "linkedin": { "authorUrn": "urn:li:person:<id>" },
    "buffer": { "substackChannelId": "<channel ID>" }
  },
  "sources": {
    "version": 1,
    "substack": { "rssUrl": "https://<feed URL>" },
    "notion": { "ideasDataSourceId": "<data source ID>" }
  },
  "timezone": null
}
```

Set `timezone` to a string such as `"America/Los_Angeles"` when configured;
use the JSON value `null` when unset.

Validation rejects unknown fields and unsupported document versions. LinkedIn
author URNs must use the `urn:li:person:` form; Buffer and Notion IDs are
non-empty and bounded; RSS URLs must use HTTP or HTTPS; timezone must be an IANA
time zone name such as `America/Los_Angeles`, `Asia/Kolkata`, or `UTC`, or
`null`. Numeric UTC offsets and aliases such as `GMT` are rejected because
Calendar event `timeZone` fields require a named zone, and a numeric offset
cannot be mapped uniquely to one. Meal planning and Notes receive the same
profile contract. Telegram IDs must be numeric and match the configured bot
token and allowed owner.

For a new deployment, provision `APP_DB`, set its ID in the production
structural manifest, and apply `app-migrations/`. Initialize the profile using
the protected `/admin/profile` endpoint behind Cloudflare Access. POST with
`operation: "migrate"` creates the row once from operator-supplied values and
does not overwrite an existing profile. The Telegram IDs must match
`TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_ID`. Read the result with GET;
it returns the current profile and revision with `Cache-Control: no-store`.

Updates use PUT with the complete profile fields from the POST body—
`telegramBotId`, `telegramUserId`, `destinations`, `sources`, and `timezone`—
omitting `operation` and adding the current `expectedRevision`. Include the
unchanged owner IDs; they must still match `TELEGRAM_BOT_TOKEN` and
`TELEGRAM_ALLOWED_USER_ID`. The profile ID and owner cannot be changed. Unknown
fields, invalid versions or values, and stale revisions are rejected. If
stored profile JSON is invalid, GET returns `profile: null`, `invalid: true`,
and the current revision; correct it with a revision-checked PUT containing
the same complete fields and owner IDs. Consumers fail closed until the
profile is valid. The endpoint accepts no credentials. Prepare write JSON in a
short-lived mode-`0600` file, send it with `Content-Type: application/json` and
`--data-binary`, verify it through GET, then remove the file. Never put actual
profile values in source control, command arguments, shell history, or logs.

The standalone `scripts/migrate-to-notion` importer is separate from the Worker
runtime and is not part of runtime profile configuration. When using it, set
its existing `NOTION_IDEAS_DATA_SOURCE_ID` environment variable from the
protected profile response as the explicit import target. For existing-deployment
rollout, maintenance-window prerequisites, migration order, verification, and
rollback, see the operational follow-up on [issue #104](https://github.com/satwikhebbar/kipp/issues/104).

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
