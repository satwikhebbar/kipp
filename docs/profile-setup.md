# Kipp user profile setup and migration

Kipp stores the deployment owner's destinations, timezone, Substack RSS source,
and Notion Ideas data source in the singleton `user_profile` row of the separate
`kipp-app` D1 database. The meal-planning database remains independent. Bot and
OAuth credentials stay in runtime secrets or the encrypted token vault.

The profile document starts with these versioned values:

```json
{
  "operation": "migrate",
  "telegramBotId": "<numeric bot ID>",
  "telegramUserId": "<numeric allowed owner ID>",
  "destinations": {
    "version": 1,
    "linkedin": { "authorUrn": "<LinkedIn person URN>" },
    "buffer": { "substackChannelId": "<Buffer channel ID>" }
  },
  "sources": {
    "version": 1,
    "substack": { "rssUrl": "<HTTPS feed URL>" },
    "notion": { "ideasDataSourceId": "<Notion data source ID>" }
  },
  "timezone": "<IANA timezone or null>"
}
```

Missing optional destination or source objects can be omitted. `timezone: null`
preserves the existing unset behavior: Calendar and meal planning use
Asia/Kolkata, while Notes has no implicit zone. The owner fields must match the
numeric bot ID from `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER_ID`.

## Protected profile endpoint

Use `/admin/profile` behind the existing Cloudflare Access setup boundary. A
GET returns the profile and revision with `Cache-Control: no-store`. POST with
`operation: "migrate"` performs create-only initialization from values the
operator supplies. Repeating the request never changes an existing row. PUT
replaces the complete destinations, sources, and timezone documents and needs
the current `expectedRevision`; it cannot change the profile ID or owner.
Unknown fields, invalid versions, malformed values, and stale revisions fail
closed. The endpoint does not accept credentials.

If the stored profile JSON is invalid, the protected GET returns
`{"profile":null,"invalid":true,"revision":N}` so the operator can replace
the row with a revision-checked PUT. Normal workflow consumers continue to fail
closed while this recovery is pending.

The standalone `scripts/migrate-to-notion` importer is a separate one-time CLI,
not a Worker runtime. If you run it, provide `NOTION_IMPORT_DATA_SOURCE_ID`
from the protected profile response as its explicit import target.

For profile writes, prepare a short-lived local JSON file with mode `0600`. Use
the same pattern for POST migration or PUT replacement (the PUT document must
include `expectedRevision`):

```sh
curl --fail-with-body --request POST "$KIPP_PROFILE_URL" \
  --header 'Content-Type: application/json' \
  --data-binary @profile.json
```

Run it with an authorized Cloudflare Access session. Do not place actual
profile values in source control, command arguments, shell history, or logs.
Verify through the protected GET and delete the temporary file after confirming
the values.

## Existing deployment migration

Run this only in an explicitly authorized maintenance window. Stop initiating
Kipp activity and pause Telegram/webhook traffic and scheduled triggers. Confirm
that no workflows, reviews, claims, or uncertain provider submissions remain;
postpone if that state is unclear. Back up the existing databases and securely
record the current configuration before changing the deployment.

Provision a separate shared D1 database named `kipp-app`, set its database ID in
the production structural manifest, and apply `app-migrations/` to that
database. Apply meal migrations only to `MEAL_PLANNING_DB`. Deploy the Worker,
then initialize the profile with the exact existing LinkedIn URN, Buffer
Substack channel ID, RSS URL, Notion data source ID, timezone (or null), and
numeric bot and owner IDs. The create-only request leaves an existing profile
untouched. Verify every migrated value and the profile owner before restoring
traffic and schedules.

Keep old configuration securely available through verification. If verification
fails, restore the previous Worker and original values while retaining the
databases and encrypted vault. Retain profile data until an operator explicitly
deletes it; deletion and database teardown are separate operator actions.
Production database provisioning, migration, and deployment are separate
operator-authorized actions.
