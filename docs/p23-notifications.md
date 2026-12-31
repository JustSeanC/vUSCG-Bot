# P23 · Operations Center notification worker

### #55 / #78 / #93 · Instructor review and questions

Crew Center is the instructor workspace. Keep the existing direct review links and decisions. Native credit can precede lesson evaluation. An approval alone must never announce a pass. The existing assignment, repeat and next-flight cards open the authenticated pilot briefing at the configured Crew Center origin. Crew Center supplies the verified lesson names and determines whether congratulations are appropriate.

Private questions are off by default. For paired qualification only, use `OC_TRAINING_REVIEW_QUESTIONS_ENABLED` on the application and `OC_NOTICE_TRAINING_QUESTIONS_ENABLED` on Pickles after the additive schema, instructor permissions, matching guild, parent, notice origin and signed managed training bridge have been verified. The service must advertise `X-OC-Training-Questions: training-question-v2`.

Before each new send, Pickles requests the signed `questionAudience` projection on the training program route. It supplies `guildId`, `questionId`, the linked trainee's `discordUserId` and all other thread members except Pickles in `observerIds` (0–64 unique Discord IDs). Crew Center must return exactly `{"allowed":true}` for the current question and audience. Pickles rechecks the link, Discord access and membership before posting. A changed audience, unavailable check or older peer stops delivery. Looking up a previous receipt grants no authority to send again.

One original question gets a Reply to instructor button without mentions. Never redirect it to another channel or DM. The modal returns the answer privately to the original instructor in Crew Center. Crew Center verifies the exact delivered message, question, enrollment and current pilot again. Web and app replies work independently of Discord. Do not log question text or answers.

On a delivery mismatch stop question leasing, preserve the receipt and check the original thread. Never repost an uncertain send. To roll back, disable the question options and retain the private table. Existing notices and credit remain independent. No command registration, live sending or deployment is part of this change.

### #93 · Private certificate notices

Keep `OC_NOTICE_TRAINING_CERTIFICATES_ENABLED` off on both Crew Center and Pickles. For an isolated rehearsal the signed service must advertise `X-OC-Training-Certificates` with the exact value `training-certificate-dm-v1`. Enable the matching worker option only with the paired service, certificate library and existing notice controls. Calendar and exam settings grant no certificate access.

On a new eligible issuance, the linked owner can receive one fixed DM directing them to **Training Center → My Certificates**. The document, certificate number, name, program and links stay out of Discord. Historical issuance and later revisions stay quiet. A closed DM has no fallback. If a send is uncertain, check the exact message and marker in the original DM only. To pause, turn the certificate option off on both sides and retain the receipts. The pilot can still open the library.

### #93 · Private exam reminders

Keep `OC_NOTICE_TRAINING_EXAM_LIMITS_ENABLED` off on both Crew Center and Pickles. The current assessment service is isolated. In a disposable paired rehearsal, enable both ends plus the existing managed assessments and notification admission and dispatch gates. The signed service advertises `X-OC-Training-Exam-Limits` and the matching worker opts into `training-exam-limit-dm-v1` separately from the calendar.

When a new required exam grade reaches the configured attempt limit, Pickles can send the trainee and their assigned instructor separate fixed prompts. Neither contains names, marks, questions, remarks, instructions or member links. Open Training Center → Assessments to act. No alternate recipient or thread is used. A changed assignment, appeal, extra attempt, disconnected account or expired notice stops the affected send. The deadline is 24 hours. If Discord is unavailable, the grade and instructor workflow remain in Crew Center. For an uncertain send, reconcile the original marker and DM only. Pause with the exam switch on both ends and keep all receipts. No retrospective generation or automated qualification follows.

### #93 · Optional private appointment notices

Crew Center and Pickles default `OC_NOTICE_TRAINING_APPOINTMENTS_ENABLED` to off. The ordinary worker, signed service, managed calendar and notice admission and dispatch gates still apply. An approved rollout requires the paired contract. No command registration or public channel is needed.

Pickles offers `training-appointment-dm-v1` only after the signed service advertises `X-OC-Training-Appointments`. Each eligible participant receives a separate direct message. The current Discord link, guild membership, exact DM room and delivery deadline must still match. The worker never redirects to an instructor thread or public destination, and never pings users or roles. Meeting instructions appear only in approved private messages. Keep them out of logs and test artifacts.

For a lost send response, check only the bot marker in the same recipient's original DM room. A missing or ambiguous match never triggers another post. An unavailable DM leaves the booking intact in Training Center. Pause with the appointment switch on both sides, allow active sends to settle and retain the delivery ledger. Unrelated private assignments and existing training thread notices continue independently.

`main` includes the deployed baseline `676187a741d3d2398ad2877d9caf19d971a624c9` by fast-forward. The original R06B source remains reachable from both shared bot branches. [Exact R06B source](https://github.com/JustSeanC/vUSCG-Bot/commit/676187a741d3d2398ad2877d9caf19d971a624c9) The existing native bridge, manual filing, pending PIREP review, training and role synchronization use their original paths.

The existing bot can use a dedicated signed HTTP scope for Crew Center communications. Configure `OC_NOTICE_WORKER_ENABLED`, `OC_NOTICE_ORIGIN`, `OC_NOTICE_ENVIRONMENT` and a dedicated `OC_NOTICE_SERVICE_SECRET` through the existing protected deployment mechanism during a separately authorized rollout. Use the installed guild identity from `GUILD_ID`. The worker is off by default. The PHP service also has separate settings for source admission and dispatch. Use mock transport and synthetic credentials for isolated qualification. Only an authorized rollout may exercise the operational guild and existing bot. A standard development push does not deploy or start the bot.

The catalog refreshes every 30 minutes and uploads bounded pages of channel, forum, active thread and role names. Crew Center administrators approve the destinations. The worker polls every 30 seconds for at most five leases. Each lease is held for 120 seconds; the backend rechecks the authoritative event and destination before it permits a send. The worker fetches the current guild, channel/thread and permission information before sending. A verified private recipient comes from the existing linked pilot relationship. Training request and progression notices use the existing private thread mapper and `TRAINING_CHANNEL_ID`.

Ordinary messages use a stable marker and a short Discord nonce. A new forum topic uses the same marker and a single external create request. Updates on the same scope and forum use the confirmed forum thread. A confirmed receipt is submitted to Crew Center with the original lease. An unconfirmed send triggers bounded, read-only marker reconciliation. An empty result is a staff-visible ambiguity. The worker does not replay an unconfirmed send based on a missing marker alone. The rate-limit receipt lets Crew Center honor provider timing. Errors contain classifications rather than raw Discord exceptions or message text.

The pending PIREP watcher, training instructions/graduation, annual activity and range reporting, and the API-usage alert still use their existing independently owned destinations. Operational notice rollout must preserve those settings. They have no P23 intake event generators. No command registration is required by the worker.

Use the existing Node 22 and MySQL fixture scripts and the signed service mock tests before promoting an exact compatible commit pair. Installed acceptance uses a separate, explicitly authorized test guild. Sample live cases include a text message, announcement channel, existing thread, forum creation and update, closed DMs, permission removal, and a lost acknowledgment.

## UI05 / FB-048: edit the original public ferry announcement

[UI05](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/7) assigns a
compatible companion worker from the shared training baseline. [Exact contributor head a86abd7](https://github.com/JustSeanC/vUSCG-Bot/commit/a86abd7ed4402ac15c8f3f62b7c01ad5ba0e58ae) This addition uses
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
{"capabilities":["ferry-message-edit-v1","staff-storage-v1","training-progression-v1"]}
```

The backend requires the corresponding capability for ferry edits, private staff
alerts or tests, and private training progression. An older worker still
receives compatible jobs, including the existing training request. An explicit
HTTP 422 with problem code `NOTICE_INVALID` permits another lease request with the
previous two capabilities, then ferry-only, then empty lease `data`. Each step
requires the same explicit schema rejection. Transport, authorization and
malformed responses stop negotiation. The next poll advertises all capabilities
again.

`training-progression-v1` covers the first, next and repeat assignments. Jobs
must have the training audience and private training delivery method. The worker
verifies the linked guild member and original private thread immediately before
sending. Progression messages have no mentions. A lost or uncertain response
uses read-only reconciliation in the pinned thread against the bot author and
delivery marker; it leaves an unverified result ambiguous.

### Public destination checks and event recovery

The bot starts with the original signed routes. Only a successful `lease` or
`catalog` response with `X-OC-Notice-Recovery: notice-recovery-v1` advertises
support. A subsequent poll signs the separate `recovery-lease` path with
`notice-recovery-v1` appended to the three capabilities above. If that poll
fails, rediscover support on the next ordinary poll unless the explicit D1 schema fallback below applies. A recovery job
returned by an ordinary lease is refused. No new enum values go to older servers.

**Check destination** reads the approved channel or forum, the bot's current
access and the saved topic if present. A `checkOnly: true` job never requests
a sending permit. It reports a `status: checked` receipt with a `failure` field
through the signed `check-result` path. Ordinary sends keep `begin` and `settle`.

| Result | Staff action |
|---|---|
| `available` | Review the original message before retrying any delivery. |
| `access_denied`, `permission_missing` | Check the bot's access, posting permissions and the forum tag. |
| `thread_closed` | Review the archived or locked topic. No new topic is created. |
| `destination_missing` | Review the configured destination. A missing forum cannot be replaced here. |
| `check_unavailable` | Try the check again. The bot could not confirm the destination. |
| `thread_missing` | Review whether the event still needs a replacement. Closing the issue in Crew Center sends nothing. |

Before sending to a thread or an existing forum topic, Pickles checks the
approved destination, current bot permissions and open state again.
An archived or locked topic stays closed. **Check destination** can explain
the hold. Read-only lookup can still confirm an earlier message in that topic.
A failed read before sending cannot produce a second post. A lost write reply
still requires reconciliation before any retry.

Only a separate authorized `replacement: true` lease may create a replacement.
It carries the original `missingThread`, a null `forumThread`, and the same
approved public forum and optional tag. The event kind must be `event-published`,
`event-changed` or `event-resumed`. Before requesting a permit and again before
creating the post, the worker requires a writable parent and Discord 404 code
10003 on that specific old topic. The permit must match the tag and contain
zero pings. Any uncertain creation is reconciled by the original delivery marker
and bot identity without another send. Neither activation nor registration is
part of this change. Use the existing compatible signed service and keep the
worker disabled until the installation is authorized.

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

A legacy edit only patches the original message. REST retries
remain disabled. `allowed_mentions` contains no parsed mentions, roles or users;
the original announcement's mention content is cleared. An edit never posts a
new message, creates or reopens a forum/thread, selects another destination, or
falls back to private delivery. A successful response must identify that same
message/channel, bot author and rendered snapshot before the backend receives
the legacy `delivered` receipt. See D1 below for optional pin evidence.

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

### D1 · Optional ferry pins and separate cleanup · disabled

[Owner decision](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/18#issuecomment-7587610454).
Keep both bot settings **false** pending a separately authorized paired rollout.
Enable `OC_NOTICE_FERRY_PINS_ENABLED=true` only for a worker serving the approved
public ledger. `OC_NOTICE_FERRY_PIN_CLEANUP_ENABLED=true` is optional and matters
only when the same signed pin request permits cleanup. Neither setting turns on
the worker, approves a destination or creates an announcement. Keep assignment
DMs separate. No command registration, message-content intent or schema change.

**Read-only access check for #18.** In the authorized bot service account and
working directory, run `node scripts/check-ferry-access.js`. The check uses only
Discord GET requests, with no gateway login, worker start or change to a message.
It checks the configured bot and guild, requires exactly one text or announcement
channel named `ferry-list` and reports effective rights and free pin slots.
The response omits IDs, message content, members and credentials. The worker,
pins and cleanup values describe the environment loaded by the check. Verify
they match the running service and the approved Crew Center destination.

If a step is `unverified`, stop there and check the named setting or access.
Require view, history, send and embed rights for the ledger, pin rights and
free capacity for new pins, and Manage Messages for cleanup. Leave other pins
alone when full. A successful read cannot prove delivery, cleanup or DM access.
Test actual writes only in the separately authorized destination.

**Private assignments.** The worker checks the pilot link and guild membership
again after the sending permit. It verifies a one-to-one DM with the same
recipient and accepts only a matching bot message. A closed DM or changed
link has no public fallback. An uncertain delivery can be confirmed only by
one matching bot marker in the original recipient's DM. Review unresolved
items in **Communications → Delivery monitor** before retrying.

**How the worker chooses a route.** Keep the existing signed routes and payloads
for older backends. With the local switch on, the worker waits for
`X-OC-Ferry-Pins: ferry-message-pin-v1` on a successful signed `catalog`,
`lease`, `recovery-lease` or `pin-lease` request. Only then does it use
`pin-lease` with both the edit and pin capabilities. The independently
advertised `notice-recovery-v1` capability also allows recovery jobs in that
batch. A failed or unreadable pin lease ends the poll. The next poll checks
support again through the ordinary signed service.

Only a public ferry status edit with `edit.pinned` (true or false) uses the
signed `pin-begin` and `pin-settle` routes. Read-only reconciliation skips
`pin-begin`. Retrying a receipt repeats only its settlement. Other jobs in
the same batch keep their original `begin`, `settle` or `check-result` routes.
The lease and sending permit have identical booleans `edit.pinned`,
`edit.pinOwned`, `edit.pinCleanup` and, only for an existing managed pin,
`edit.pinAt` (UTC with milliseconds). Missing the entire group leaves legacy
edits unchanged. A changed decision requires a new lease. A confirmed edit
returns the original message and channel plus `pinOwned`, `pinAt` only when owned,
and an optional `pinWarning`. The announcement remains usable if pinning fails.

**Discord access.** Retain the ordinary read, history, send and embed checks.
Use [Pin Messages](https://docs.discord.com/developers/topics/permissions)
for pinning. The locked discord.js 14.18.0 predates that flag and current
route helpers, so the worker uses bit 51 and the documented
[message pin routes](https://docs.discord.com/developers/resources/message#pin-message).
On a forum it pins the confirmed message inside the authorized child thread.
It never changes the forum's featured topic. A terminal request removes only a
pin whose stored provider timestamp still matches. Discord exposes no atomic
compare-and-delete, so avoid parallel manual changes during handover.

**Optional cleanup.** Discord can add a system notice. The worker records the
latest message ID before PUT and checks at most five newer messages. An empty
result gets one more read after 250 ms with a fresh pin timestamp check.
A full page or competing pin notices for this ferry leave ownership unverified.
The one [type 6 pin notice](https://docs.discord.com/developers/resources/message#pin-messages)
must match the bot, guild, channel, original message, pin generation and operation.
Cleanup also requires Manage Messages, fresh original content and the same
pin generation. Immediately before deletion the worker verifies the same
system notice and timestamp. A manually pinned system notice stays in place.
There is no historical sweep, bulk delete or repeated deletion.

| Staff sees | Safe next step |
| --- | --- |
| `pin_manual` | Staff control this pin. Check the original and leave manual changes intact. |
| `pin_permission`, `pin_capacity` or `pin_rate` | Check access or wait. Discord [error 30003](https://docs.discord.com/developers/topics/opcodes-and-status-codes) currently means 250 pins. Never evict an unrelated pin. Review before a pin-only retry. |
| `pin_unverified` | Check the exact post. The worker cannot prove who changed its pin. A lost reply or missing system notice does not transfer ownership. |
| `cleanup_permission` or `cleanup_unverified` | Check for a remaining system notice. Preserve uncertain evidence and avoid cycling the pin to retry cleanup. |

**Pause and verify.** Pause new requests in Communications, reconcile any
pending receipt read-only, then turn off the two worker switches under a
separate change approval. Existing posts and staff pins stay in place.
Rehearse in an authorized private guild before activation, including actual
thread support, timestamps, pin permission withdrawal, system notice timing,
a wrong author, lost replies, no mentions and independent DMs.
Mock tests use `test/operationsFerryPins.test.js` and an optional private
`OC_NOTICE_PIN_FIXTURE` from the paired PHP worker test. They cannot prove
installed Discord behavior.

### Contributor checks

Use the documented Node **22.23.5** and locked dependencies:

```bash
npm ci --ignore-scripts --no-audit --fund=false
node --test test/ferryAccess.test.js test/operationsNotices.test.js test/operationsFerryPins.test.js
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

## UI05 / FB-049 and FB-052: private staff alerts and controlled tests

`staff-storage-v1` admits two fixed kinds, `storage-capacity` and
`staff-notice-test`, with `audience: "staff"`. They use the existing signed
service, lease, begin and settlement path. No new bot token, webhook, database
grant or command is introduced. Both backend feature gates and their separate
saved policies default off. Legacy and ferry-only requests cannot receive a
staff job.

The staff lease adds `staff: {accessRoles: [...], pingRoles: [...]}` and retains
one exact approved `target` with `method: "post"`, a text-channel ID and a null
tag. The optional storage ping is one approved access role; a test always has
empty ping roles. There is no authored template, personal recipient, forum,
thread, edit, cross-guild destination or public fallback. Storage rendering is
owned by the backend and contains aggregate retained/reserved/allowance totals,
current band and measurement time, without trainee identifiers, recording keys,
URLs or credentials. The ledger does not claim to measure provider billing.

### Current access checks

The bot freshly fetches the guild, complete roles, its own member and guild
owner, and the exact channel before resolution, again after `begin`, and during
reconciliation. Its bounded proof requires all of the following:

- The channel is a text channel in the configured guild, with explicit
  `@everyone` View Channel deny and no `@everyone` Administrator permission.
  Raw overwrite bits are checked without Administrator bitfield inference, and
  current effective `@everyone` visibility is independently rejected.
- Every role that grants channel visibility, including every Administrator
  role, exactly matches the access roles the Administrator approved in the
  staff policy. The bot's own managed role is treated as the required service
  access. The only additional exception requires the explicit Dyno approval below.
- The current guild owner holds one of those approved visible roles. Direct
  member View Channel grants, except the current bot's own grant, hold delivery.
- Current bot permissions allow viewing/history and, for a create, messages and
  embeds. Optional mention permission is checked separately from role access.
- At most 300 roles, 250 overwrites and 32 visible roles are inspected. Policy
  access roles are capped at 16. Missing metadata or an exceeded bound fails
  closed. No member enumeration or private operational records are fetched.

**Approved Dyno access.** By default every other bot with Administrator holds
delivery. For a single owner-approved staff destination, verify the guild,
text channel, Dyno's managed role and its Discord bot user from the live role
tag. Set `OC_NOTICE_DYNO_ACCESS` on the bot to those four decimal IDs in that
order, separated by colons, then restart the single worker. No Discord
permission change is needed. Keep the channel private, select only approved
staff roles and leave mentions empty. Confirm a fresh catalog and check for
pending effects before enabling the storage policy.

The bot verifies the exact tuple and Administrator access in the catalog,
refresh, send and reconciliation checks. A direct View Channel grant still
holds delivery. Dyno cannot be selected or pinged. This approval never applies
to pending reports or trainee threads. To reverse it, pause storage delivery,
remove the setting, restart the worker and verify the policy is held again.

Catalog entries may include a versioned `staff` access proof with
`everyoneDenied`, `memberAccess`, `ownerCovered`, `complete` and sorted `roles`.
The backend requires a proof from the last five minutes at admission and begin.
Staff-capable lease responses also return at most two saved `staffTargets` so
the bot can refresh those configured destinations on each polling cycle,
including paused policies. An unavailable destination clears usable staff
evidence. A missing staff observation holds that route without preventing the
worker from completing ordinary leases it already received.

### Sending, ambiguity and tests

A staff create uses the fixed stable marker, deterministic nonce and disabled
transport retries. The response must identify the same channel, bot author and
canonical permitted payload. A failed acknowledgment retries only the exact
settlement. An uncertain response becomes ambiguous; it never triggers another
create. Reconciliation checks at most the latest 35 messages in the same current
restricted channel and requires the exact saved `expectedMessage`, including
content and ordered embed fields. Marker-only matches are insufficient.

An explicitly confirmed Administrator test has a separate policy and backend
test gate. It can run with ordinary collection and the saved general dispatcher
paused. The environment dispatch gate, current Administrator authority, current
approved private route, five-minute preview expiry and global five-minute test
cooldown still apply. An earlier pending or ambiguous test blocks another test.
The action does not open ordinary admission or lease unrelated operations.

The synthetic checks use no Discord network calls:

```bash
node --test test/operationsNotices.test.js test/operationsStaffNotices.test.js
OC_STAFF_CONTRACT_FIXTURE=/absolute/path/to/staff-notice-v1.json node --test test/operationsStaffNotices.test.js
```

Generate that fixture with the backend's `backend/tests/staff-notice-portable.php
--fixture <path>` under PHP 8.1. Both exact-source native Laravel/MySQL lanes and
an explicitly authorized installed private test-channel acceptance remain
separate gates. The owner-nominated live channel and actual Discord access have
not been verified by these mocks.

## Earlier paired qualification

Retain the [original P23 receipts, approved operational guild boundary and rollback instructions](https://github.com/JustSeanC/vUSCG-Bot/blob/fa730fd79ac5f9d3d33e9e6917f89d3ebf0b3d78/docs/p23-notifications.md#qualified-pair). The historical checkout procedure does not apply to the current service layout. For current paths, backups, worker drain and verification use [integration and release](integration-and-release.md).
