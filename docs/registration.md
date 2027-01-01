# Pending pilots and the staff registration card (#78)

## Before the change

The deployed release eab0eea and development base 20d885f agree on [the previous activation command](https://github.com/JustSeanC/vUSCG-Bot/blob/eab0eea6c924950747c73546629e47b8b9c3b904/commands/activate.js). The command had no initial registration publisher. It looked through the most recent 100 registration posts for an embed field that resembled a pilot number. It replied to that post or sent another message. Neither establishes the original publisher or a durable registration receipt.

The command checked a cached staff role and required the target member. A manual Stage Zero selection also caused a fresh staff and link check. Bot advisory locks guarded competing bot commands. They could not serialize a native website decision. An SQL update set the account to active and assigned rank 12 directly. It did not require pending and non-deleted state and could not invoke native account-state or rank events, approval mail or their listeners. Higher ranks and observed link conflicts were checked separately. Nickname and role errors could be logged and still lead to an apparent success. The separate link upsert left room for a partial activation.

A unique private training thread, the member link and rank/state were treated as evidence of an earlier completed activation. That could skip a missing welcome or failed member addition. The existing Stage Zero instruction receipt is independently keyed by the native user and has its own delivery recovery. Enrollment was an optional follow-up. Neither implies a completed flight or a qualification.

## Integration boundary

Crew Center owns the staff decision, account eligibility, native change, Discord link and durable onboarding record. Pickles verifies the current Discord role and member, submits the same signed decision for the slash command and the button, and processes only leased work. No applicant record, member role, channel, command or webhook is changed by deploying disabled code. Use only synthetic registrations for development. Live transition and audience confirmation require a coordinated rollout.

## Staff experience

The [native entry rank](training-p07-mysql57-compatibility.md) is O-1 Ensign (12). Pickles assigns the separate Cadet role in Discord. From C2000 onward, activation uses the hourly rank sync format immediately, for example `C2000 ENS Example P`. Lower pilot numbers keep the existing format without a title.

On a pending registration, select the **VATSIM CID** to check the applicant’s profile. When enabled, the staff card and private **Activate Pilot** and `/activate` reviews show **VATSIM pilot hours** from the VATSIM Core API via Crew Center. **Checked** shows the lookup time in your local time. The linked Stats page may report a different total. **0h 00m** is a measured zero. **Unavailable** means no usable reading. A valid profile link stays available either way. Staff decide Stage Zero independently. Activation removes the hours and lookup time from the card.

Sean [confirmed permission](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/78#issuecomment-8274177515) for private staff display and retention. Keep live switches off until the authorized rollout. Edits to a linked applicant’s private review request a fresh signed preview. A withdrawal or unavailable reading drops the previous hours and time without losing the selected member or welcome note. If Crew Center cannot verify the application or staff access, reopen the current record before confirming. Checking a pending activation never submits a second decision.

For pending registrations, a withdrawal or an unreadable privacy choice suppresses the number and check time. An unrecorded choice can use the separately authorized staff display without creating a consent record. Refresh the same staff card after withdrawal. A role-restricted profile link remains available. Keep registration separate from the hours integration.

On a linked registration, select **Activate Pilot**, then **Activate · Send Stage Zero** or **Activate · Skip Stage Zero**. That is two actions. An unlinked applicant requires one additional member selection. Verify the applicant’s identity independently before choosing **Link & activate**. A welcome note is optional and visible in the pilot’s private thread. The same review opens from `/activate`. Enrollment is a separate choice.

A lost confirmation offers **Check status**, a read-only lookup. The review retains the note and member when the same registration is still pending. A changed account requires a fresh review. Once the account is active, use **View in Crew Center** to check onboarding. Do not repeat activation to repair a Discord step.

## Read-only registration check

With authorization for a Discord access check, run `node scripts/check-registration-access.js /private/approved-registration.json` from the Pickles directory using the existing protected service settings. Registration may stay disabled. The check uses REST reads only, without opening the gateway, contacting Crew Center, searching applicants, reading messages, starting a worker or changing any settings.

Keep the JSON file outside the repository. Use the separately approved routing record. A check against a copy of the running configuration could miss unintended changes. Supply string fields `botId`, `guildId`, `registrationChannelId`, `commandRoleId`, `trainingChannelId` and `instructorRoleId`. Set `crewOrigin` to the approved HTTPS origin without a trailing slash. Supply `readerRoleIds` as an array of all approved staff role IDs in strings. Include `dynoAccess` only for the approved managed exception, in the same tuple format as the service setting. No token or secret belongs in this file.

Exit code zero confirms the configured staff audience, bot access, role order, training lead, private thread permissions, Stage Zero delivery prerequisites and Cadet access to the guide. Cadets need to be able to answer the welcome in the private thread. They do not need permission to post in its parent channel. `registrationEnabled` reports the existing flag. On failure, `unverified` identifies the first check to review. Keep the rollout on hold and compare that setting with the approved record. Do not widen access to pass a check.

This is a point-in-time Discord check. Crew Center must verify native routing, the shared signing configuration, data permissions, withdrawal handling and permission to display hours separately. Applicant-specific links, role order, private thread membership and delivery still require checks at the time of use. Offline regression uses `node --test test/registrationAccess.test.js` with synthetic REST fixtures.

## Update only the existing /activate command

Use the approved Pickles service settings. With permission to read Discord, run `node scripts/register-activate-command.js` to compare the current guild command with the shared registration options. This preview works while registration is disabled. A missing, ambiguous or unexpected definition stops the comparison.

During the approved coordinated switch, pause submissions, stop Pickles and verify the access check above. Use a fresh owner-only backup directory outside the checkout. Keep that directory for rollback.

- Run `node scripts/register-activate-command.js --apply PRIVATE_DIRECTORY` to back up the existing command and update its options. Expect confirmation that Discord now shows shared registration. The command ID, permissions and other commands stay unchanged.
- For an approved reversal, keep submissions paused and run `node scripts/register-activate-command.js --rollback PRIVATE_DIRECTORY` with the same directory. Expect confirmation that the original options match. Restore the paired configuration before resuming.

These commands leave the service flags alone. If verification fails or the saved update differs from Discord, keep registration paused. Compare the original command and the saved response with Discord before any further change. Do not use the full command publisher for this switch.

## Paired rollout and reversal

1. Verify the approved Crew Center and Pickles pair, native and link constraints, protected restore point, Discord role hierarchy, registration audience, training lead and private thread permissions. Establish which listener currently sends the registration notification. Plan one cutover for all processes so there is one publisher and one account writer. Do not replay historical publications. Verify Pickles can read and append the existing training instruction attempt ledger. Stage Zero saves the original channel and a registration marker in the same transaction. On delayed sends, recheck the exact private thread, account, reviewer, instructor access and current participants. A changed destination or unauthorized participant must stop delivery.
2. Use the managed training bridge origin, guild and signing configuration. The independent flag is `OC_REGISTRATION_ENABLED`. It requires the managed bridge enabled, `COMMAND_STAFF_ROLE_ID`, `TRAINING_CHANNEL_ID`, `INSTRUCTOR_PILOT_ROLE_ID`, the existing `OC_REGISTRATION_CHANNEL_ID` and a comma-separated `OC_REGISTRATION_ROLE_IDS` list of exactly the approved staff readers. Any pre-existing managed bot exception requires an explicitly verified guild, channel, role and bot tuple in `OC_REGISTRATION_DYNO_ACCESS`. No new permission is requested. Do not log configuration, message contents or applicant details.
3. During an authorized switch, stop legacy submissions and duplicate publication first. Enable the matching backend route, worker and bot command together. Compare the slash command definition before updating only the approved command. On the enabled path only, the Discord member option becomes optional, welcome notes are capped at 500 characters and the Stage Zero prompt explains the choice during review. Never fall back to writing native accounts directly while shared registration is enabled.
4. Check one authorized registration from initial staff post through the exact edited card, thread membership, welcome, optional Stage Zero receipt and account status. **Activated** disables the button. The card contains no welcome notes. Any staff email supplied by the backend is shown only on the pending card after an exact audience check. VATSIM hours can be unavailable and never decide eligibility.
5. If uncertain, suspend new intake and stop the registration worker before restoring the prior compatible code, settings, listener and command definition together. Keep completed accounts, roles, enrollment, thread IDs and durable receipts. Resolve outstanding registrations before resuming the earlier path. Never clear the ledger, reverse verified activations or force another registration.

## Recoverable delivery

Crew Center may lease an `hours` edit after the initial post. Pickles verifies the staff audience and fetches the exact bot-owned registration message for that pilot. The job and card must both be pending. No Discord link is required. The edit returns the original `messageId` in the existing receipt. Never repost or ping anyone on refresh. A missing or changed message requires reconciliation in Crew Center.

The optional preview and card fields are `cid`, `profile`, `pilotHours` and `pilotHoursAt` (UTC). Only the exact `https://stats.vatsim.net/stats/{cid}` link for the supplied CID is shown. A null reading clears the earlier hours and timestamp. Pickles makes no VATSIM requests. The existing staff, pilot identity and confirmation checks still apply.

If email verification is withdrawn while the application is pending, Crew Center can send a **clear-only hours edit**. It carries just `id`, `step: hours`, `lease`, `requestId`, `pilotId`, `messageId` and `clearOnly: true`. On the matching private, bot-owned pending card, replace the measured value and observation time with **Unavailable**. Leave all other fields and buttons alone. A retry confirms the existing edit. No new message, mention, link, application decision or staff action is required. Reject ambiguous cards and any other job shape. Use the matching Pickles build before starting this scheduler.

For an unlinked applicant on the website, the signed `member` check looks up just the selected member in the configured guild, checks Command Staff access to the approved private room, verifies the pending native account and rejects a conflicting link. It returns the account username for identity review. No role, account, link or message changes during this check. The staff member must confirm the person independently of any similarity between names.

Preview, confirmation, claim and receipt use distinct signed paths under `/api/oc/v1/service/registration`. Staff proof, registration revision, the original message ID for card actions and a fresh Discord member check protect the decision. Each worker claim handles one step and returns its lease and receipt. A known rejection can retry. An ambiguous create or send stays held. A lost receipt does not cause an immediate repost. Exact status edits, role changes and membership are repeatable. A prior thread needs unique ownership and authorized participants. A matching welcome from Pickles is reconciled. A reused thread without that evidence is held for review.

When Stage Zero is requested, the training worker owns the single keyed instruction and any delivery retries. Before sending, Pickles checks that the trainee and original reviewer each still have one active, email-verified phpVMS account. If either check fails, correct the account issue and let the worker retry the same instruction. Registration checks that instruction again after a late or lost response. Only a matching pilot, guild, member, thread and recorded message complete this step. A queued or ambiguous send never authorizes a second message from registration. Neither waiting nor recovery grants enrollment.

Run `node --test test/registration.test.js` with synthetic fixtures. Set `OC_REGISTRATION_CONTRACT_FIXTURE` to an isolated synthetic PHP export containing preview, confirm and jobs to verify the actual paired response shapes. Local fixtures alone do not establish installed permissions, native listener delivery, Discord acceptance or uncoached usability.
