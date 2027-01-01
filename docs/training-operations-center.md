# vUSCG Training Operations Center

For annual records, duration corrections, and the reviewed legacy tracker import, see the [training audit and import guide](training-audit-and-import.md).

## Open the dashboard

Instructor Pilots and Command Staff use `/pilot manage pilot_id:3275` with the public phpVMS pilot number. The ephemeral dashboard shows rank when available, verified Discord linkage, enrollment and configured lesson counts, current qualifications, recent training, and follow-up. The six main buttons are **Record Evaluation**, **Qualifications**, **Training Progress**, **Send Materials**, **Manage Enrollment**, and **Training History**. Use **Back**, **Refresh**, or **Close** to navigate.

Open `/pilot roster` for the staff overview. The default view shows active training. Choose **Filter or Sort** to see active, paused, completed, follow-up, or pending-review enrollments. Use **Choose Program** to narrow the selected status to a specific program. Sort by pilot number or last training activity, browse pages, and select a pilot to open the same dashboard. **Find Pilot** accepts an exact public number, with an optional `C`, or a name prefix. If multiple pilots match, select the intended pilot from the results. **Staff Statistics** shows current enrollments and qualification totals. Use **Instructor Activity** and **Change Dates** to browse verified signoff activity over an inclusive UTC date range. Historical signoffs without a verified Discord instructor are reported separately.

Roster follow-up means an active enrollment has no effective evaluation or has reached the existing `TRAINING_FOLLOWUP_DAYS` threshold (30 by default). **Pending Qualification Review** means an active enrollment has one or more configured lessons, all have been passed, and the corresponding qualification is unrecorded. Staff still make an explicit qualification decision. Programs with no confirmed curriculum can show configured lesson counts and completed slots. A specialty resource category or qualification can exist without a lesson-based program.

## Record an evaluation

1. Choose **Record Evaluation**, the active training program, the configured lesson, and the outcome.
2. Choose **Add Details** to enter a date, private comments, or an accepted PIREP ID. The default training date is today UTC.
3. Review the pilot, lesson, date, and outcome, then choose **Save Evaluation**. Review history before choosing **Mark Intentional Repeat** for a standalone attempt. An accepted PIREP allows one effective record per lesson and outcome.
4. Choose **View Training Progress** or return to the pilot dashboard. Progress shows existing lesson credit and the latest effective evaluation for each lesson. History includes voided records and private comments. Routine trainee-thread updates include the outcome and instructor identity.

The Discord **Record Training** button opens the evaluation screen with the pilot and exact submitted report preselected. It is available on pending and accepted reports. The same report must still be owned by that pilot when saving. The instructor can save the evaluation before approval. Native approval applies flight accounting and leaves training qualifications unchanged.

## Record a qualification

Open **Qualifications**, choose **Grant Qualification**, and select a qualification. Mission Rated requires choosing Rotary Wing or Fixed Wing. Review the configured lesson count and audit note, then confirm. Command Staff can revoke an active qualification with an audit reason. **Audit History** shows review events and any recorded external delivery state.

| Action | Instructor Pilot | Command Staff |
| --- | --- | --- |
| Grant MR, DLQ, HITRON, BLACKJACK, MQ-9 or VIP | Yes | Yes |
| Grant Instructor Pilot | — | Yes |
| Revoke a qualification | — | Yes |
| Start, resume, or explicitly reopen RW, FW, DLQ, HITRON, BLACKJACK, MQ-9, or VIP | Yes | Yes |
| Start or resume another enabled program | — | Yes |
| Pause enrollment, void an evaluation, or reconcile a delivery | — | Yes |
| Record evaluations, send materials, or read staff reports | Yes | Yes |
| Manage the resource catalog through `/training-config` | — | Yes |

VIP is organization-wide. It records a grant or revocation in training history with no native award, type rating, Discord role, or graduation queued. Any future native VIP award mapping needs a separately authorized native award ID, integration changes, and validation.

The qualification screen shows recorded training-system decisions. Existing native synchronization and graduation controls still govern external effects. Keep `VUSCG_QUALIFICATION_SYNC_ENABLED`, `VUSCG_TYPE_RATING_SYNC_ENABLED`, `VUSCG_IP_ROLE_SYNC_ENABLED`, `VUSCG_TRAINEE_RATING_SYNC_ENABLED`, and `TRAINING_GRADUATION_ENABLED` disabled under the existing release holds.

## Share materials or manage enrollment

**Send Materials** lists active categories in the database. Choose a category, optionally add a note, review the verified recipient, and confirm. As configured, specialty resources can be shared independently of an enrollment or qualification. An empty category explains that Command Staff need to add links.

**Manage Enrollment** shows each program’s status. Choose a track to enroll, resume, or explicitly send updated instructions to an active trainee. Where the program has an active resource category with the same code, configured materials are captured in the delivery. The existing delivery worker checks the verified recipient and private thread. If it cannot confirm delivery, keep the event ID and inspect the delivery before sending a new request.

After `/activate` succeeds, Command Staff with a verified pilot link see **Optional training enrollment**. Choose and confirm each desired track independently to enroll in both. **No Training Yet** and closing the screen submit no further enrollment. Stage Zero and the private training thread keep their existing activation behavior. Reopen `/pilot manage` or use `/training enroll` if the enrollment prompt expires. A repeated activation with the same verified account and existing private thread reuses it and skips the activation update and registration log.

### Enrollment lifecycle

**Active** enrollments can receive evaluations and appear on the active roster. **Paused** enrollments retain their lessons and history while training is suspended. **Completed** means a qualification completed that specific enrollment. Completed tracks retain all progress and evaluations and appear under the completed roster filter. The dashboard also lists enabled programs in which the pilot is not enrolled.

A confirmed MR grant completes only the matching RW or FW enrollment. A DLQ, HITRON, BLACKJACK, MQ-9, or VIP grant completes that specialty's enrollment if one exists. Live grants can complete paused enrollments for the same program. The grant, completion state, and linked audit entry are committed together. A failure rolls them back together. If no matching enrollment exists, the qualification is granted on its usual terms.

**Manage Enrollment → [program] → Reopen Training** returns a completed enrollment to the active roster. Enter a reason and review the original qualification event before confirming. **Training History → Enrollment Audit** shows completion and reopening together. A qualifying instructor or Command Staff member may reopen an approved program. Material sharing sends only the selected resources. Revoking a qualification removes it from the current qualifications list and leaves the completion record intact. If retraining is appropriate, explicitly reopen it. A reopened enrollment remains open until another authorized lifecycle decision, such as a new qualification grant. Existing lesson credit remains visible.

### Specialty programs

DLQ, HITRON, BLACKJACK, MQ-9, and VIP are enabled programs on a fresh training catalog. An existing disabled program or customized title is preserved. Each uses the active resource category with the same code when one is configured. Start enrollment and send instructions even before lessons are added. Zero configured lessons does not enter the Pending Qualification Review filter. Stage Zero and the separate Instructor Pilot qualification and resource category keep their existing roles.

To add approved lessons, have Command Staff review the program code, stable lesson ID, official lesson name, and display order. A database operator can then apply a reviewed, versioned seed change to `vuscg_training_lessons (program_id, lesson_id, name, sort_order, active)` on staging and later on the authorized database. Use one row per reviewed lesson and preserve IDs with evaluation history. Keep `vuscg_training_programs.curriculum_complete` false until the complete syllabus is approved. The evaluation menu discovers active lessons from this catalog. Use `/training-config` for resource links.

Command Staff can navigate to **Administration** for the enrollment screen, audited evaluation correction, qualification history, instruction deliveries, and staff statistics. Resource management continues in `/training-config`. For uncertain delivery, inspect the private thread and use **Reconcile or Retry** on the saved event. The worker reconciles against the existing message marker before sending again under its recovery rules.

## Interface example

```text
/pilot manage pilot_id:3275

C3275 — <pilot name from phpVMS>
Rank: <phpVMS rank when available>
Verified Discord account: <linked account when verified>

Training enrollments     Recorded qualifications     Recent training
<program and progress>   <active decisions>          <latest activity>

[Record Evaluation] [Qualifications] [Training Progress]
[Send Materials] [Manage Enrollment] [Training History]
[Administration]                           Command Staff
[Refresh] [Close]
```

## Future controlled release

Deploy this branch only after approved isolated testing. Run `npm ci` and `bash scripts/test-training-release.sh` with Node.js 24 and Docker. Use `node deploy-commands.js --print` for an offline preview. Register via `node deploy-commands.js` only with approved guild credentials. Registration adds `/pilot` alongside the existing commands. Continue using the existing `GUILD_ID`, staff role IDs, training thread configuration, and follow-up and instruction-delivery settings. There are no new environment variables.

Apply migration 009 after 006 and 008 in the verified database profile. Back up the database, pause qualification writers, and schedule a window for an ALTER that can rebuild or lock the history table on MySQL 5.7.44. Use the selected, known database and a client that stops on the first error. The migration installs the replacement actor guard before retiring its predecessor. It preserves the revocation-reason guard and all history, inserts VIP only when missing, and preserves existing VIP resource category configuration.

```bash
# MySQL 5.7.44 after inventorying the database and pausing qualification writers
mysql --login-path="$MIGRATION_LOGIN_PATH" --skip-reconnect \
  --init-command="SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'" \
  "$APP_DB" < migrations/mysql57/009_training_vip.sql
```

Use `migrations/009_training_vip.sql` on the MySQL 8.4 CHECK-constraint profile. An upgrade that restores the MySQL 5.7 profile onto 8.4 can retain its enforced foreign-key guards. Apply the 5.7 migration before taking that upgrade dump. Check `SHOW CREATE TABLE vuscg_training_qualification_events` for the replacement actor guard and the unchanged revocation-reason guard. Verify the catalog row is `vip` with scope `organization`. Migration 009 can be replayed after an interrupted import on its original profile. Use the cutover tooling from the `vuscg-pirep-production-v1` tag only for that historical release.

### Deploy enrollment completion

1. Match the [dedicated service account](integration-and-release.md#bot-service-context) and bot checkout to the exact owner-approved source. Record the currently deployed commit, Discord command definitions, and any existing local configuration and PM2 process. Back up files and the selected database. Pause bot and training writers for the schema change, and allow time for an InnoDB rebuild or metadata lock on the enrollment table.
2. Confirm migrations through 009 already exist, then apply 010 using the same file on both tested MySQL profiles. Use the existing verified connection and a client that stops on the first error. Migration 010 seeds the approved specialty programs, adds the current completion reference and its consistency guard, and creates the audit history table. Existing active and paused rows retain their state. Repeating the migration preserves existing records.

   ```bash
   mysql --login-path="$MIGRATION_LOGIN_PATH" --skip-reconnect \
     --init-command="SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'" \
     "$APP_DB" < migrations/010_training_enrollment_completion.sql
   ```

3. Verify `SHOW CREATE TABLE vuscg_training_enrollments` contains the completion reference and `fk_training_enrollment_completion_guard`. Check `vuscg_training_enrollment_events` exists and the seven program codes appear in the catalog. Review counts and enrollments against the backup baseline.
4. With the existing entry verified stopped, use the approved Node.js 24 runtime, run `npm ci --omit=dev`, and preview with `node deploy-commands.js --print`. Update the guild with `node deploy-commands.js` only under separate registration approval. Use the checked restart only when authorized. Keep the existing environment and native synchronization flags. The release changes the optional phpVMS trainee worker's stale-queue check. Keep native workers disabled under their existing holds and install the compatible worker before any separately approved enablement.
5. Check the active and completed roster filters, specialty definitions, and a reviewed control account in the approved integration environment. When ready, run the optional reconciliation below under an approved change reference.

### Reconcile historical graduates

From the approved release checkout, load explicit `DB_HOST`, `DB_PORT` (default 3306), `DB_NAME`, `DB_USER`, and the existing protected database credential. Keep the dry-run report private because it contains pilot and audit identifiers. Start with read-only access and optionally scope the review to a public pilot ID.

```bash
umask 077
node scripts/reconcile-training-enrollments.js --pilot-id C3270 > completion-review.json
# For the full roster, omit --pilot-id and review the entire resulting file.
```

Inspect `counts.eligible` and the pilot, program, qualification event, and enrollment version on each row. Have Command Staff approve the file for that database, then use the authorized writing account against the same server and schema.

```bash
node scripts/reconcile-training-enrollments.js --apply completion-review.json \
  --review-ref "$APPROVED_CHANGE_REFERENCE" > completion-results.json
```

Apply rechecks each reviewed enrollment under lock. It handles a still-active matching qualification, skips paused or changed rows, and excludes enrollments deliberately reopened for recurrent training. Results show `completed`, `already_recorded`, or `changed` by pilot and program. A changed row yields exit code 2 and requires a fresh dry run before reconsideration. Rows commit independently, so retry a reviewed batch after an interruption to recover its receipts. The run records its approval reference, keeps qualification records, and never queues a native effect.

### Rollback

Stop the new bot, retain migration 010 and its audit records, and restore the prior approved bot and guild command definitions. The previous bot excludes completed rows from active lists but can display them as paused. The database guard still blocks treating them as active. Use the lifecycle-capable release for reopening and audit display. Review any grants recorded during rollback and run a new dry-run reconciliation after redeployment if applicable. Avoid dropping audit tables or restoring a database dump over newer operational records.

For a rollback, stop the new bot, preserve all history and 009 constraints, restore the prior reviewed bot and its guild command definitions. Disable VIP in the qualification catalog if needed before reopening. On MySQL 5.7.44, restore a bot build that understands the replacement guard or backport that guard detection before resuming qualification writes. The v1 PHP sync worker also expects the original guard on 5.7.44. It can stay disabled. The compatible worker in this branch recognizes both versions and keeps the release flags unchanged. Preserve the archive and activation settings of the deployed phpVMS PIREP bridge.

Sessions are ephemeral, scoped to the requesting staff member, the guild, the message, and the pilot, and expire after ten minutes or a restart. Reopen the dashboard after an expiry. Each authenticated update rechecks the staff role and verified phpVMS identity. Discord displays already-delivered ephemeral messages according to its own client behavior.

## Future phpVMS web integration boundary

A future `crew.vuscg.com/training` interface can call a trusted server-side adapter using the same phpVMS database and training operations. The Discord implementation separates the component/session adapter under `utils/training/operationsDiscord/` from `operations.js`, `service.js`, `qualifications.js`, `instructions.js`, and `dashboard.js`. The core service handles evaluation validation and persistence, qualification policy, enrollment checks, resource snapshots, and database-backed audit state. Reporting reuses the same bounded queries.

- Authenticate through phpVMS using its server session. Resolve approved staff permissions from explicit server-side phpVMS role mappings, with separate Instructor Pilot and Command Staff permissions. Resolve the verified staff and pilot identities from the database. Keep credentials and the staff role, reviewer ID, and target binding under server control. Apply CSRF protection to browser mutations and recheck permissions at commit. If a separate service is used, authenticate server-to-server calls and keep them off the public browser route.
- Use `operations.js` for evaluated, authorized commands and `qualifications.commitChange` with a trusted `authorizeActor` and transactional `verifyIdentity` callback. Use shared read queries for profile, progress, roster, and history behind the same staff and self-access checks. Keep comments private in the server response.
- Give each mutation an immutable request identifier, bind it to the confirmed target and reviewed intent, and return the existing audit receipt on retry. Today the audit and delivery schema stores Discord snowflakes and verified Discord reviewer links. The first web adapter must use a verified linked staff account and a compatible request-ID namespace, or extend the schema with a versioned source, principal and request ID before accepting independent web users.
- Keep enrollment version and qualification event checks inside the existing transaction. Let the evaluation service enforce active enrollment, PIREP ownership/state, and uniqueness. Use the durable outbox for Discord delivery and let the existing worker own retries. The website should use these service contracts, including for edits and revocations, so concurrent actions share the same locks and receipts.

This branch contains the Discord interface and service boundary. Web routes, staff role mappings and a browser implementation are future work.


## Private instructor actions

**Development only · #55 / #78.** Pilots can use `/training request`, choose **Program** and send once. An instructor reviews the request before any enrollment. There is no pilot number, mandatory reason or second confirmation. The reply is private. Check **Training Center → Your training requests** for pending or uncertain results.

The menu uses the seven public disciplines, independent of active requests or unpublished curricula. Crew Center checks the linked pilot and current program availability. The signed `POST /api/oc/v1/service/training/request` contains only the current guild and member proof, interaction ID and program. A lost response permits one retry with the same interaction ID and unchanged proof after a fresh member check. A denial, throttling or changed membership stops the retry. Existing private review notifications retain their own controls.

**Review new applicants.** In development, use `/training requests` in the configured guild. Pickles privately lists up to 50 pending applicants in your authorized programs, 25 per page. Choose a pilot and program, answer **Stage Zero required?** for RW or FW and choose **Confirm enrollment**. For an eligible paused trainee, check the same request and choose **Confirm resume**. Pickles preserves that training history. The pilot number identifies the applicant even if the display name is missing. The private list contains no request comments. If a request changes, reopen the list. A failed or expired review cannot fall back to a new enrollment.

Enable this command only with the matching Crew Center instructor contract and command registration. It uses the same signed instructor service and stays off with instructor actions. Existing program enrollment, filing and human qualification checks remain in effect.

Staff use `/training manage` in the configured guild. Enter the public pilot number without the C and choose **Program**. The reply is visible only to you.

**New enrollment.** Check the pilot and program. For Rotary Wing or Fixed Wing, select **Yes** or **No** in the **Stage Zero required?** menu. There is no default. **Yes** directs you to a Stage Zero CFI when prior completion is unverified. **No** shows the regular lesson or the reason it must wait. Choose **Confirm enrollment** once. For specialty programs and Stage Zero itself there is no extra question. Crew Center checks prerequisites, authority and availability for the individual trainee. The menu lists program names without granting access. If the result is uncertain, **Retry same decision** keeps the original program, choice and record version.

**Current trainee.** Add `pirep_id` to select a specific original flight.

**Flight review.** Choose **Open Crew Center review** to see the original report, syllabus and route. This link can also appear on a lesson without a recording or while the pilot still owes one. For a verified recording, choose **Download recording** on that page. Sign in as the same instructor. Check the version before deciding. If the selection expires, the recording changes or access is unavailable, run `/training manage` again. Opening or downloading a recording never accepts a report or passes a lesson.

On an eligible flight, **Approve PIREP** posts flight credit separately from **Pass lesson** or **Request a refly**. Name the maneuver to repeat in the refly instructions. To clarify a detail first, use **Ask a question**. A pilot can answer privately in Training Center on the web or desktop or with **Reply to instructor** on the verified private thread card. The original instructor reads the answer on the same review. An answer never changes credit or evaluates the lesson.

If Crew Center rejects a reply because the review changed, check **My flight questions** for the current question and any saved reply. If Pickles cannot confirm delivery, check the same record before trying again. Pickles never resends automatically or posts the answer to the thread.

The signed instructor lookup optionally requests `X-OC-Review-Selection: 1`. Only a 32-character lowercase hexadecimal response header from that lookup can add the private button. The URL uses the configured Crew Center origin and a ten-minute fragment. The selection grants no access and leaves the desktop selection intact. Earlier services can omit it without changing the JSON contract or the decision workflow.

1. Check the pilot and choose an available action. If nothing is available, read the explanation in the card.
2. Enter evidence or a reason only when requested. Use **Add comments** for optional flight feedback. **Edit details** keeps your previous text and generates a new review.
3. Check the result shown and choose **Confirm** once. **Cancel** ends the review. No code or second application is needed. A flight evaluation alone grants no qualification, flight hours or credit. When the separate MR decision is available, review its own requirements and confirmation. A queued decision still awaits the authorized award worker.

If a field needs correction, **Edit details** keeps your other valid entries. If Crew Center briefly loses contact before confirmation, choose **Retry preview** to review the same draft. Pickles checks permissions and the selected record again. These drafts stay in memory only while the private review is open.

If a record changed, rerun the command. If confirmation timed out, **Retry same decision** rechecks the exact reviewed request. Never repeat an uncertain change through a different command. If the card has closed, check the current record first.

Once Crew Center confirms a request, enrollment or evaluation, Pickles can retry the same private reply once if Discord loses the acknowledgement. That retry never repeats the training action or sends a separate message. If you still cannot see the outcome, check the pilot’s current training record.

### Program review notifications · #55 / #93

**What instructors see.** Command changes **Can teach** in Training Center. Pickles checks again at startup and every ten minutes. A new pending review can mention one program role, for example **@RW Instructor**. Changing the card or recovering a receipt never sends another program ping. A shared role gives no access to the room, training evidence, evaluation or command. No list of names appears. If verification fails the existing private review can still appear quietly.

**Before activation.** Install the matching Crew Center roster, signed bridge and native PIREP projection. Verify a distinct IP program list in the backend, a protected persistent Pickles working directory, the intended guild, linked instructor accounts, the existing instructor and Command roles, member inventory, Manage Roles below Pickles and permission to mention these roles at the private destination. Verify the intended instructors can already see the review and read history. Do not grant extra channel permissions for notifications. Keep the switch unset on the legacy deployment. Activation requires separate authorization.

**Turn on** with `OC_TRAINING_REVIEW_ROLES_ENABLED=true` and the standard controlled restart. Pickles creates any unbound roles in order, after checking the guild and the signed roster. Names are RW, FW, DLQ, HITRON, Blackjack, MQ-9 and VIP followed by “Instructor”. These roles have no permissions, no channel overrides, no separate sidebar grouping and no general mention permission. Existing roles with similar names are never adopted. Protect the private ID receipt `pending_training_review_roles.json` with the other private delivery state. Never add it to source control. Use a single watcher and preserve the receipt across upgrades.

**Verification.** The signed `reviewRoles` read on the managed program route accepts one guild and up to 64 unique instructor or former holder IDs. Each response carries only the same ID and a sorted list of IP programs. A confirmed empty list removes only the dedicated memberships. An unresolved account changes nothing for that person. A sole CFI or Command role grants no program mention. Membership also requires the base Discord instructor role. The watcher processes up to 16 individual changes per pass, removals first, then checks each result. It rechecks access and assignment before a new mention. A missing or stale holder, unavailable proof, Stage Zero or an affected thread membership problem suppresses the program mention. Verify the next natural eligible card and a subsequent edit privately. Never replay history to test the switch.

**Pause** with `OC_TRAINING_REVIEW_ROLES_ENABLED=false` and the same restart. This stops synchronization and program pings, retains roles and receipts, and keeps private review available. Removing the variable restores legacy behavior including the broad instructor mention. If setup stops with a pending or temporary receipt, preserve it, compare the exact create operation with the guild audit and reconcile the verified ID before resuming. Never clear an ambiguous receipt or retry creation by name. Keep ordinary private review enabled while resolving a collision or unavailable roster.

### Instructor specialties · #93 / #55

Use **/training manage** to choose the pilot and rating. A confirmed restriction appears privately with the rating, action and next step. For example, “You’re not authorized to evaluate Fixed Wing. Ask a Fixed Wing instructor or Command for help.” A service outage, stale review or uncertain earlier confirmation gets its own recovery guidance. Never echo a server error, review reference or trainee details in a refusal.

Only a verified HTTP 403 with `TRAINING_COMMAND_DENIED` and the exact type `urn:vuscg:problem:training-instructor-scope:<action>:<program>` may supply the specific refusal. Use the six verbs in `specialtyDenial` and the seven instructor codes in `programPolicy`. An opaque confirmation is checked against the original private choice. Preserve the same review for an uncertain receipt. Do not repeat the write under a new review.

Legacy training screens also need a fresh server membership check. Pickles sends only the linked instructor's proof and `projection=teaching` to the signed program endpoint. Crew Center returns only `teaching`, an array of exact IP program codes. Empty means no IP access through this command. Explain the attempted action and direct staff to Crew Center → Training Center → Manage training. An empty IP list says nothing about independent chief instructor authority. A lookup failure, malformed response, disabled configured connection or old peer closes the action. Existing restrictions still apply independently. Partial lists allow matching direct actions. Use **/training manage** instead of displaying a history or dashboard covering other programs. Pilot self-service and independently authorized Command access remain separate. A standalone legacy bot with no connection configured has no roster support.

**Installation remains on hold.** Pair the signed read and the bot before enabling the roster. Verify membership removal, dual IP and chief instructor roles, current assignments, independent administrative powers, private replies, rechecks at confirmation and missing access on an already open screen. The paired deployment requires the protected connection to stay configured. Do not roll back to an unrestricted older bot or remove its settings while roster restrictions apply. Pause the affected staff actions first, preserve all teaching restrictions and receipts and verify the compatible pair before resuming. No command registration, role grant, enrollment, evaluation or pilot notification is needed for these offline checks.

### Compatibility and rollback

The compatible Crew Center managed writer, signed `request` and `instructor` endpoints under `/api/oc/v1/service/training/` and the instructor-actions gate must be ready first. Legacy training and qualification commands retain their separate authorization. Leave `OC_TRAINING_INSTRUCTOR_ACTIONS=false` on Pickles until separately authorized. It requires the existing enabled managed bridge, its protected HTTPS configuration and the configured guild. In a separately approved rollout use the same settings for the command definition and single running bot. Verify the guild registration diff adds only `request`, `requests` and `manage` to `/training`. Restore the prior flag and command definition on rollback. A stale registered command is refused when disabled.

Every lookup, review and confirmation uses a fresh guild membership check, a new signed interaction and a server-side check of the linked instructor and program. No pilot data or review key is stored in a control ID. The bot holds only the current card in memory, up to ten minutes. A separate review expires within five minutes. Only the matching caller, guild and private reply can advance the current card. No managed change falls through to a native bot write.

Exercise `node --test test/trainingRequest.test.js test/trainingInstructor.test.js test/trainingManaged.test.js test/trainingConfirmReceipt.test.js test/training.test.js` with synthetic responses. This covers disabled behavior, private self-service requests, review, corrections, stale controls, changed permissions and uncertain receipts. Guild registration, a real Discord session and uncoached acceptance require separate evidence.

## P24D managed programs

### Review progress and confirm a decision (#55, 0.7.1e)

Pilots use `/training progress`. Staff use `/training pilot` or **Manage → Training Progress**. For a managed enrollment, these views use Crew Center’s enrolled revision and selected pathway. The currently assigned lesson can be ahead of an earlier flight awaiting review. Only effective passes or verified prior credit count. Waivers are excluded. **Progress unavailable** means Pickles could not verify the curriculum or result. Check Training Center in Crew Center. Keep the original enrollment and review.

For managed flights, use **Instructor Review** in Crew Center or the authorized private instructor workflow above. Complete an existing private code confirmation with `/training confirm`. **Evaluation saved** states the recorded outcome. Linking a report is a separate action. Neither operation approves the PIREP. If the response is uncertain, check the existing review before taking any further action. Pickles never repeats the code sign-off on a lost reply.

Standalone records and earlier attempts remain in history. New private updates distinguish a standalone result from managed progress. Roster review flags and aggregate catalog pass counts cover the legacy catalog only. Select an individual pilot for enrolled progress.

**Compatibility.** Deploy Crew Center first. The existing signed challenge returns `success: true` with `receipt` of `evaluation_saved` or `association_saved`, `outcome`, `expected` revision and `nativeState`. The older bot recognizes the success field. Pickles requests `projection: progress` through the existing signed program route after its staff or self checks. Only explicit legacy programs retain native progress calculations while the bridge is on. No new command, database grant or feature setting is required. If both sides need rollback, restore Pickles first and verify the prior service before restoring Crew Center. Never replay a sign-off or notification.

For paired regression set `OC_P27_RECEIPTS` and `OC_TEST_P28_PROGRESS_LOG` to the matching synthetic P19B staff-web `php.log`. Run `node --test test/trainingConfirmReceipt.test.js test/trainingProgress.test.js` in the checked bot source. Never use live logs or records.

### Enrollment

**Existing commands and Fixed Wing with two Stage 3 options.** When using the original enrollment or reopening command, follow the private Crew Center link, find the pilot and choose **Little Rock** or **Mobile**. Review the current curriculum, enter the reopening reason if needed, then use `/training confirm` with your own fresh code. Only the linked, authorized instructor may complete that review. If the curriculum changed, reopen the review and check the choice again. For an uncertain result, check the enrollment first. Never repeat a write through a legacy command.

The signed program check can return `requiresTrackReview` after staff authorization. The bot leaves track and published revision together on the server. A confirmation rechecks authority and revision under the enrollment lock. Resume, pause and updated instructions retain the original run. Single-path and unmanaged programs keep their existing workflow. Install the compatible Crew Center change first. Leave the bridge disabled until installed protections and staff acceptance pass. No command registration change.

Managed enrollment and lifecycle actions use the Operations Center PHP writer. The isolated bot needs an approved HTTPS origin and a separate 64-character lowercase hexadecimal secret shared only with the managed-training service. Configure these with `OC_TRAINING_MANAGED_BRIDGE_ORIGIN` and `OC_TRAINING_MANAGED_BRIDGE_SECRET` through the protected environment. Keep `OC_TRAINING_MANAGED_BRIDGE_ENABLED=false` before the compatible backend, database writer fence and role mappings have been verified. The bridge requires the configured `GUILD_ID`.

A protected flight-linked evaluation is reviewed in Crew Center Training Center. The existing Discord record and correction actions recognize the exact native guard refusal and open the authenticated review for that PIREP. A guarded refusal does not retry the write through a different path. Linked legacy writes lock the native report and pilot before enrollment. Protected P27 decisions remain in training history without counting toward the bot's legacy lesson completion. The existing Discord review bridge continues to use the native PIREP disposition and accounting service.

The bot fetches current guild membership and roles for each managed command. Staff use `/training confirm` to complete a reviewed Crew Center or Operations Center command with the code shown there. Existing enrollment commands use the reviewed enrollment version for managed writes. A lost managed response is an uncertain outcome. Check the authoritative enrollment or request before submitting a new command. Unmanaged programs retain their existing commands and instruction delivery. The database fence protects managed programs even if an older bot is restored.

Private request notifications are independently controlled by the existing P23 worker and Crew Center's managed-notice settings. The one initial notice uses the pilot's verified private training thread and the approved Instructor Pilot role (1186042519029555330). A missing link, thread, current member or mention permission leaves the request available in Crew Center. Verify the installed role, training parent, private thread access and role approval in the Crew Center destination catalog before enabling delivery. There is no alternate destination for these requests.

## Managed qualification decisions

After the final flight, review the trainee and choose the separate qualification decision in the same application. An authorized reviewer must confirm the decision for a different pilot. A pass alone cannot grant a qualification. If the decision remains pending after five minutes, refresh the record and inspect qualification history before retrying.

Keep `OC_TRAINING_MANAGED_AWARDS=false` until the matching Crew Center service and worker have been qualified and activated together. The worker also requires the managed bridge and instructor actions flags, the correct guild and distinct Command Staff and Instructor Pilot roles. A reviewer needs one of those current Discord roles plus Crew Center authority for the exact program. No new Discord command or inbound bot listener is needed.

The worker polls the signed `POST /api/oc/v1/service/training/award` endpoint for one human-confirmed decision and verifies that exact decision again under native locks. The existing qualification writer commits the event, active status, matching enrollment completion and eligible delivery jobs together. The unique `oc`-prefixed receipt ties retries to the existing decision.

| Enrollment program | Qualification and delivery |
| --- | --- |
| RW or FW | MR for that track only. Retains the existing graduation workflow. |
| DLQ, HITRON, Blackjack, MQ-9 or VIP | The matching organization-wide qualification only, with a fresh check for current RW or FW Mission Ready status. Only that specialty's enrollment closes. Existing rating targets and the separate VIP award delivery setting are preserved. No MR graduation or rank change. |

The signed `program` identifies the enrollment. The signed `qualification` is `mr` for a track or the exact specialty program ID. The writer derives native scope from the existing program policy. It refuses Stage Zero, IP, unmapped awards, self-approval and mismatched scopes. Both pilot links are rechecked.

To pause, disable managed awards on Crew Center and Pickles, then restart the single bot instance under the approved operating procedure. Keep committed events and receipts. Check any in-flight decision against its native event and enrollment before retrying. Do not grant again to fix a delivery problem. Exercise `test/managedAwards.test.js` and the disposable `test/trainingMysql.test.js` lane before rollout.
