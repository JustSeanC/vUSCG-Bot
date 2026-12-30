# Pending pilots and the staff registration card (#78)

## Before the change

The deployed release eab0eea and development base 20d885f agree on [the previous activation command](https://github.com/JustSeanC/vUSCG-Bot/blob/eab0eea6c924950747c73546629e47b8b9c3b904/commands/activate.js). The command had no initial registration publisher. It looked through the most recent 100 registration posts for an embed field that resembled a pilot number. It replied to that post or sent another message. Neither establishes the original publisher or a durable registration receipt.

The command checked a cached staff role and required the target member. A manual Stage Zero selection also caused a fresh staff and link check. Bot advisory locks guarded competing bot commands. They could not serialize a native website decision. An SQL update set state and rank to the active Cadet values directly. It did not require pending and non-deleted state and could not invoke native account-state or rank events, approval mail or their listeners. Higher ranks and observed link conflicts were checked separately. Nickname and role errors could be logged and still lead to an apparent success. The separate link upsert left room for a partial activation.

A unique private training thread, the member link and rank/state were treated as evidence of an earlier completed activation. That could skip a missing welcome or failed member addition. The existing Stage Zero instruction receipt is independently keyed by the native user and has its own delivery recovery. Enrollment was an optional follow-up. Neither implies a completed flight or a qualification.

## Integration boundary

Crew Center owns the staff decision, account eligibility, native change, Discord link and durable onboarding record. Pickles verifies the current Discord role and member, submits the same signed decision for the slash command and the button, and processes only leased work. No applicant record, member role, channel, command or webhook is changed by deploying disabled code. Use only synthetic registrations for development. Live transition and audience confirmation require a coordinated rollout.

## Staff experience

On a linked registration, select **Activate Pilot**, then **Activate · Send Stage Zero** or **Activate · Skip Stage Zero**. That is two actions. An unlinked applicant requires one additional member selection. Verify the applicant’s identity independently before choosing **Link & activate**. A welcome note is optional and visible in the pilot’s private thread. The same review opens from `/activate`. Enrollment is a separate choice.

A lost confirmation offers **Check status**, a read-only lookup. The review retains the note and member when the same registration is still pending. A changed account requires a fresh review. Once the account is active, use **View in Crew Center** to check onboarding. Do not repeat activation to repair a Discord step.

## Paired rollout and reversal

1. Verify the approved Crew Center and Pickles pair, native and link constraints, protected restore point, Discord role hierarchy, registration audience, training lead and private thread permissions. Establish which listener currently sends the registration notification. Plan one cutover for all processes so there is one publisher and one account writer. Do not replay historical publications.
2. Use the managed training bridge origin, guild and signing configuration. The independent flag is `OC_REGISTRATION_ENABLED`. It requires the managed bridge enabled, `COMMAND_STAFF_ROLE_ID`, `TRAINING_CHANNEL_ID`, `INSTRUCTOR_PILOT_ROLE_ID`, the existing `OC_REGISTRATION_CHANNEL_ID` and a comma-separated `OC_REGISTRATION_ROLE_IDS` list of exactly the approved staff readers. Any pre-existing managed bot exception requires an explicitly verified guild, channel, role and bot tuple in `OC_REGISTRATION_DYNO_ACCESS`. No new permission is requested. Do not log configuration, message contents or applicant details.
3. During an authorized switch, stop legacy submissions and duplicate publication first. Enable the matching backend route, worker and bot command together. Compare the slash command definition before updating only the approved command. On the enabled path only, the Discord member option becomes optional, welcome notes are capped at 500 characters and the Stage Zero prompt explains the choice during review. Never fall back to writing native accounts directly while shared registration is enabled.
4. Check one authorized registration from initial staff post through the exact edited card, thread membership, welcome, optional Stage Zero receipt and account status. **Activated** disables the button. The card contains no welcome notes. Any staff email supplied by the backend is shown only on the pending card after an exact audience check. VATSIM hours can be unavailable and never decide eligibility.
5. If uncertain, suspend new intake and stop the registration worker before restoring the prior compatible code, settings, listener and command definition together. Keep completed accounts, roles, enrollment, thread IDs and durable receipts. Resolve outstanding registrations before resuming the earlier path. Never clear the ledger, reverse verified activations or force another registration.

## Recoverable delivery

For an unlinked applicant on the website, the signed `member` check looks up just the selected member in the configured guild, checks Command Staff access to the approved private room, verifies the pending native account and rejects a conflicting link. It returns the account username for identity review. No role, account, link or message changes during this check. The staff member must confirm the person independently of any similarity between names.

Preview, confirmation, claim and receipt use distinct signed paths under `/api/oc/v1/service/registration`. Staff proof, registration revision, the original message ID for card actions and a fresh Discord member check protect the decision. Each worker claim handles one step and returns its lease and receipt. A known rejection can retry. An ambiguous create or send stays held. A lost receipt does not cause an immediate repost. Exact status edits, role changes and membership are repeatable. A prior thread needs unique ownership and authorized participants. A matching welcome from Pickles is reconciled. A reused thread without that evidence is held for review.

Run `node --test test/registration.test.js` with synthetic fixtures. Set `OC_REGISTRATION_CONTRACT_FIXTURE` to an isolated synthetic PHP export containing preview, confirm and jobs to verify the actual paired response shapes. Local fixtures alone do not establish installed permissions, native listener delivery, Discord acceptance or uncoached usability.
