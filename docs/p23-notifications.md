# P23 · Operations Center notification worker

`main` includes the deployed baseline `676187a741d3d2398ad2877d9caf19d971a624c9` by fast-forward. The previous branch, `codex/r06b-operational-reliability`, is retained. The existing native bridge, manual filing, pending PIREP review, training and role synchronization use their original paths.

The existing bot can use a dedicated signed HTTP scope for Crew Center communications. Configure `OC_NOTICE_WORKER_ENABLED`, `OC_NOTICE_ORIGIN`, `OC_NOTICE_ENVIRONMENT` and a dedicated `OC_NOTICE_SERVICE_SECRET` through the existing protected deployment mechanism during a separately authorized rollout. Use the installed guild identity from `GUILD_ID`. The worker is off by default. The PHP service also has separate settings for source admission and dispatch. Use distinct service credentials, origins and guilds for the isolated test and live environments. A standard development push does not deploy or start the bot.

The catalog refreshes every 30 minutes and uploads bounded pages of channel, forum, active thread and role names. Crew Center administrators approve the destinations. The worker polls every 30 seconds for at most five leases. Each lease is held for 120 seconds; the backend rechecks the authoritative event and destination before it permits a send. The worker fetches the current guild, channel/thread and permission information before sending. A verified private recipient comes from the existing linked pilot relationship. Future private training notices use the existing private thread mapper and `TRAINING_CHANNEL_ID`; their producer is outside P23.

Ordinary messages use a stable marker and a short Discord nonce. A new forum topic uses the same marker and a single external create request. Updates on the same scope and forum use the confirmed forum thread. A confirmed receipt is submitted to Crew Center with the original lease. An unconfirmed send triggers bounded, read-only marker reconciliation. An empty result is a staff-visible ambiguity. The worker does not replay an unconfirmed send based on a missing marker alone. The rate-limit receipt lets Crew Center honor provider timing. Errors contain classifications rather than raw Discord exceptions or message text.

The pending PIREP watcher, training instructions/graduation, annual activity and range reporting, and the API-usage alert still use their existing independently owned destinations. Operational notice rollout must preserve those settings. They have no P23 intake event generators. No command registration is required by the worker.

Use the existing Node 22 and MySQL fixture scripts and the signed service mock tests before promoting an exact compatible commit pair. Installed acceptance uses a separate, explicitly authorized test guild. Sample live cases include a text message, announcement channel, existing thread, forum creation and update, closed DMs, permission removal, and a lost acknowledgment.

## UI05 / FB-048: edit the original public ferry announcement

[UI05](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/7) assigns a
compatible companion worker on `fix/v0.6.0-ui05-notices`, starting from
`dev-0.6.0` at `9851399534b216eb08f498ca35f8fd9f18adbdc7`. This addition uses
the existing signed notification scope and outbox. It introduces no bot command,
database grant, token, deployment, or production activation.

Crew Center owns the ferry state projection, original confirmed delivery receipt,
approved destination and notice pause rules. The bot renders no independent
operational interpretation: claimed, in-flight, pending review, intermediate
arrival, loading, unloading and completion remain backend decisions. Updates
contain no private assignee, report or training identity. Only a **public**
`ferry-status` job can use the edit operation. Individual, training and beta
audiences remain on their existing paths and cannot use this capability.

### Negotiation and wire identity

The worker requests leases with the following signed `data`:

```json
{"capabilities":["ferry-message-edit-v1"]}
```

The backend leases edits only to a worker that advertises that exact capability.
An older worker continues to receive create-only jobs without an `operation`
property. An updated worker retries an empty lease `data` object only after an
HTTP 422 response whose parsed problem code is exactly `NOTICE_INVALID`. A
timeout, malformed response, authorization error or unrelated service failure
never triggers a downgrade. The next polling cycle advertises the capability
again, so a later server upgrade does not require a persistent compatibility
setting.

An edit lease retains the existing job identity, stable marker and approved
`target` (`post` or `forum`), with these additional fields:

```json
{
  "operation": "edit",
  "kind": "ferry-status",
  "audience": "public",
  "edit": {
    "messageId": "991000000000000004",
    "channelId": "991000000000000003",
    "revision": 1,
    "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

These are synthetic identifiers. IDs are Discord snowflake strings; revision is
an integer from 1 through 1,000,000,000; digest is a lowercase SHA-256 identity
computed by the backend. The worker treats the signed digest as opaque. For a
forum destination, `channelId` must be its existing confirmed child thread. For a
post destination, it must be the approved channel or thread itself.

`begin` retains `{id, lease, recipient: null}`. A sending permit contains
`tag: null`, `message`, and the same `edit` identity. The backend may coalesce to
a newer revision/digest at `begin`; message and channel IDs cannot change,
revision cannot decrease, and the digest cannot change under the same revision.
The exact rendered footer is the stable marker followed by a newline and
`Ferry update <revision>`. Edit content is empty, with empty role and user mention
lists. Renderer fields are the existing title, description, color, footer text
and ordered embed fields.

### Exact-message editing and recovery

The worker fetches the pinned message directly before `begin` and again before
PATCH. It verifies the approved guild/destination, thread relationship, current
read/write permissions, bot authorship and stable marker. It rejects a newer
observed ferry revision and unexpected attachments/components. A same-version
message with different rendered content is a delivery issue. An already matching
snapshot can be acknowledged without another PATCH.

The only external write for an edit is PATCH of the pinned message. REST retries
remain disabled. `allowed_mentions` contains no parsed mentions, roles or users;
the original announcement's mention content is cleared. An edit never posts a
new message, creates or reopens a forum/thread, selects another destination, or
falls back to private delivery. A successful response must identify that same
message/channel, bot author and rendered snapshot before the backend receives
the unchanged `delivered` receipt shape.

The backend serializes edits per original delivery, coalesces unsent updates and
holds newer work while a prior edit is leased, sending or ambiguous. Worker
revision checks protect against an observed newer message; they do not turn
Discord PATCH into a conditional transaction. A failed acknowledgment retries
the exact settlement receipt, without repeating the edit.

Reconciliation leases include `expectedMessage` with the exact permitted
`{embed, content, mentions}`. The worker reads the pinned message and compares
canonical rendered fields, including order, text, color and footer revision.
Discord's `type` metadata and an omitted versus explicit false field `inline`
do not change that comparison. The original stable marker alone never proves
the update was applied. Reconciliation can read a closed thread if existing read
permissions permit it; it never reopens or writes it.

The existing rate-limit receipt carries provider timing. Missing/deleted
messages, wrong authorship, changed message content, stale updates and uncertain
edits use `message_missing`, `message_owner`, `message_changed`, `stale_edit` and
`uncertain_edit`. During reconciliation, failures remain ambiguous. The backend
retains them for bounded reconciliation or staff review; no replacement
announcement is inferred. Notification failure never changes native movement,
flight credit, ownership or operational transactions.

### Contributor checks

Use the documented Node **22.23.5** and locked dependencies:

```bash
npm ci --ignore-scripts --no-audit --fund=false
node --test test/operationsNotices.test.js
npm test
npm run check
```

For the paired backend witness, export its actual synthetic lease and sending
permit as JSON with `job`, `permit`, `originalMessage` and the fixture `botId`.
The original message uses Discord's `id`, `channel_id`, `author`, `content` and
`embeds` shape. Run the same suite with
`OC_NOTICE_EDIT_FIXTURE=/absolute/path/to/backend-fixture.json`; its additional
case passes those exact bytes through edit and read-only reconciliation. No
external Discord service is contacted by that fixture.

The focused suite covers capability negotiation, exact-message edits for forums
and channels, refreshed permits, stale and duplicate work, audience/permission
denials, empty mentions, lost acknowledgments, deleted messages, rate limits,
interrupted edits and exact-snapshot reconciliation. Existing create and private
training cases remain included. Run the existing disposable MySQL fixture and
the Operations Center PHP 8.1/8.3 + MySQL 5.7.44 lanes for the exact compatible
source pair. Synthetic transport tests make no real Discord connection; they do
not establish installed Discord acceptance. Record both source SHAs and the
actual remaining qualification gaps in the UI05 handoff.
