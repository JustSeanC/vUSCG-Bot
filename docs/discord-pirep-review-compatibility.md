# Discord PIREP review

## v0.7.1a · Managed training submissions (#55)

The private case card shows the submitted flight, program, lesson, recording availability, instructor evaluation and PIREP status. **Review Flight** opens the exact report in Crew Center. Sign in with an authorized instructor account to evaluate it. A pilot can check Training Center for the next eligible lesson while a review is pending. This link grants no access by itself. Staff still decide the PIREP separately.

The watcher verifies the linked trainee, one active private case under the configured training parent, its members and instructor access. It can mention only the configured Instructor Pilot role on the first post when Discord permits it. An unavailable case can use the verified private reviewer channel described below. If neither destination is safe, use Crew Center. Existing deliveries stay in their original channel. Recording, evaluation, approval and rejection changes update the same message without another mention. A lost acknowledgement is reconciled only against an identifiable message in the reserved destination.

### Operator procedure

1. Verify the approved compatible source, existing production settings, one service process and its original working directory. Preserve the protected originals of each changed file, the current delivery cache and any existing start record. Install the matching application projection and signed status controller before the bot. Lint the PHP files with the installed runtime and verify signed status before proceeding.
2. Stop only the verified bot process and confirm its PID has exited. Keep its settings, private files and working directory. Apply the matched bot changes and run the installed Node syntax check on each changed script. Confirm the existing bot identity, guild, training parent, Instructor Pilot role, bridge origin and staff channel. No new command registration, worker, decision permission or role grant is needed.
3. If the owner authorized recovery for one specific outstanding submission, use the procedure below while the watcher is stopped. Otherwise skip recovery. Restart that same single process and confirm it stays healthy. Preserve both private files named below across restarts. The first upgraded start records the cutoff for new submissions. No routine bulk recovery of older managed reports runs.

**One authorized missing notification.** From the original service directory pass only the original report ID on private standard input. Keep it out of arguments, logs and shell history. The following example uses a protected input file outside the checkout.

~~~sh
node scripts/reconcile-training-review.js --check < "$PRIVATE_REPORT_INPUT"
~~~

On `verified` the original card is already present. On `not-pending` or `not-outstanding` stop without sending. Only `ready` or `found` permits the next two commands. They recheck current evidence, send once or adopt the existing card, then verify its exact contents. An earlier legacy staff card stays in place and retains its separate resolution receipt.

~~~sh
node scripts/reconcile-training-review.js --deliver < "$PRIVATE_REPORT_INPUT"
node scripts/reconcile-training-review.js --check < "$PRIVATE_REPORT_INPUT"
~~~

Expect `confirmed` followed by `verified`. On an interruption, changed evidence, unexpected result or remaining repair lock, keep the watcher stopped. Check the original report, exact card and private receipt before doing anything else. Never clear a reservation to make another send. Retain a stale lock until the prior process has exited and its outcome is known.

**Rollback.** Stop the verified process. Preserve the latest `pending_pireps_cache.json` and `pending_training_since`, including all post-deployment receipts and reservations. Restore only the backed-up matching source, verify files, signed status and access, then restart one process. The previous watcher preserves the new markers but cannot refresh those cards. Use Crew Center while the correction is offline. If the latest receipts or their destinations cannot be verified, keep the watcher stopped until reconciliation. Do not restore an earlier cache, refile a report or reverse a decision.

## v0.7.0 · Legacy qualification compatibility and PIREP approval

Choose **Review guidance** on the original pending report. Only a verified Instructor Pilot or Command Staff member gets the private explanation. If the pilot’s qualification needs review, ask an administrator to follow the Crew Center qualification link. The private link uses `/operations-center/training-center/legacy` with the internal pilot identifier. The older `/operations-center/training/{program}` path opens a training program instead. Restore only previously earned qualifications supported by evidence. Recheck this same report afterward. Never manufacture a lesson or file another report to clear a hold.

- **Ordinary review.** Check the original flight. Staff may see a filing workflow, source or rank rule when a matching receipt exists. An unknown reason requires a Crew Center check.
- **Evaluation due.** Use **Record Training** only for a real evaluation. Check the lesson, result and report before saving. Review the pending PIREP separately. A managed assignment opens the Training Center review instead.
- **Already reviewed.** The card keeps **View**. Earlier buttons cannot start a fresh evaluation. Staff can still link an independently accepted report to a real lesson through the explicit training command under active enrollment and the usual permissions.

A historical Mission Ready import cannot override a prior revocation or a missing current status for an existing decision. If an earlier import follows a revocation, its old rating cannot satisfy VIP admission for that track. An independent current Rotary Wing or Fixed Wing qualification can still satisfy the prerequisite. Preserve the history and have an administrator reconcile disputed evidence in Crew Center.

### Operator checks before use

1. Install the complete matched bot checkout and its [VuscgCustom controller](../integrations/phpvms7/modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php) **after** the native patch chain during the approved coordinated release. Verify the matching application `TrainingReview::discordReview` and receipt table. Preserve the signed bridge URL, existing secret, verified primary database, review gates and original message cache. No new Discord command, database grant or decision permission is needed.
2. Verify the configured guild, instructor and command roles. Set `PENDING_PIREP_FALLBACK_CHANNEL_ID` to a private text channel for those reviewers. Deny View Channel to everyone by default. Only the configured reviewer roles, Discord administrators and the bot may see it. At least one reviewer role must have access. The owner needs a covered role. Remove individual view grants except for the bot. Give the bot read, history, send and embed permissions. A missing or unverifiable destination keeps the review in Crew Center. Never substitute a public channel.
3. An active, unique private case with a verified pilot member receives a new card only for a confirmed evaluation request. PIREP reviews and linked signoffs never reopen archived threads. The watcher updates existing cards in place. After refreshing the report, Pickles checks the selected thread’s participants or the staff channel’s access again before posting or editing a managed review. If that audience cannot be verified, the attempt stops without sending elsewhere or changing the receipt. Preserve one bot instance, the cache and its directory through restart. If an edit fails, check the same message and original report before taking further action.
4. With a separately authorized test guild, confirm the review types above, unauthorized denial, same-message refresh after correction, stale control refusal, restart recovery and one persisted decision. Stop on wider visibility or conflicting evidence. To roll back, stop the approved bot, preserve the cache and receipts and restore the previously verified paired source and settings. Keep Discord decisions disarmed until the native and signed checks pass. Do not reverse a filed report or a qualification to undo software.

**Unconfirmed delivery.** Before sending, the bot saves a reservation for exactly one destination in `pending_pireps_cache.json`. A lost reply, crash or missing receipt leaves that review on hold across restarts, even if the channel or pilot changes. Open the original PIREP in Crew Center, check the original channel for a previous message, then decide the report in Crew Center. Never clear the reservation to force another post. Keep the receipt for staff reconciliation. If the cache cannot be read or saved, leave the watcher stopped until its private store and exact receipts are verified. Do not replace the cache with an empty file.

Signed status carries the pending review category. For confirmed managed reports the optional training projection binds the native pilot, program, lesson, recording category and evaluation status to the report and revision. Comments, grades, recording links and instructor identity stay private. Missing managed evidence holds the card. Decisions still use the original signed revision and native accounting locks. Pending training writes require fresh positive confirmation at preview and save. Under the shared report lock the state and revision must still match. Each tick uses at most six signed reads within the existing limit of 30 per minute, including fresh checks before dispatch. The watcher rotates through managed submissions and receipts while keeping the newest 50 window for legacy dispatch. This is a notification aid, never an authority for credit.

Offline checks use `node --test test/managedReviewCard.test.js test/operationsNotices.test.js test/pirepBridge.test.js test/pirepReviewRouting.test.js test/trainingOperations.test.js test/training.test.js test/trainingPirep.test.js` and `php -n integrations/phpvms7/tests/PendingReviewPortable.php`. The PHP fixture exercises the real signed controller with a synthetic policy and connection. Keep application policy, native accounting and installed Discord qualification separate.

## Historical 0.4.0 installation reference

This update pairs the existing Discord review messages with the native revision used by Crew Center. It supports the audited phpVMS concurrency repair before Operations Center flight activation and the same native review contract after the 0.4.0 patch chain. Use Operations Center commit `424c94ed385651b96f81b364f73882d16e5aaead` as the reference. [Native patch order and checksums](https://github.com/JustSeanC/vUSCG-Operations-Center/blob/424c94ed385651b96f81b364f73882d16e5aaead/backend/native-patches/README.md) · [Native integration handoff](https://github.com/JustSeanC/vUSCG-Operations-Center/blob/424c94ed385651b96f81b364f73882d16e5aaead/docs/development/P19B1-NATIVE-FLIGHT-HANDOFF.md)

## Files and prerequisites

| Install location | Source in this repository |
| --- | --- |
| Existing bot directory | [utils/pirepBridge.js](../utils/pirepBridge.js), [utils/pendingPireps.js](../utils/pendingPireps.js) |
| `$WEB_ROOT/modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php` | [VuscgCustom controller](../integrations/phpvms7/modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php) |

Both sides require the native concurrency repair with `PirepService::VUSCG_REVIEW_PROTOCOL === 1`, `withLockedPirep()`, `reviewRevision()` and `review()`. Confirm the existing concurrency schema includes nullable ASCII binary `CHAR(32)` `pireps.vuscg_review_revision`, the native filing marker and the signed nonce table. There is no new migration or dependency in this update. Continue to use the primary writer for bridge status and review. The bot needs read access to `vuscg_review_revision` alongside its existing projections. [Concurrency schema](../integrations/phpvms7/pirep-concurrency/schema.sql) · [Nonce table](../integrations/phpvms7/bridge-nonces.sql)

Keep the existing HTTPS bridge URL and HMAC secret, throttle, Discord guild, reviewer roles, notifications and Laravel production settings. Production decisions still require both `PIREP_BRIDGE_PRODUCTION_DECISIONS_ENABLED` and the existing release activation record. With shared flight review enabled, approval also checks for native training review protocol 1. An authorized instructor can record a submitted pending report from its Discord card or `/training record`, then approve or reject using the existing native revision-aware decision. Native acceptance checks the completed evaluation for that report. Current flight eligibility and subsequent filing are independent of evaluation progress. Install the coordinated Crew Center and bot increments for the training hotfix.

## Coordinated installation

1. Verify the exact source and schema on an isolated copy. Confirm the installed review controller has no additional local approval policy. Retain any verified local checks in the reviewed merged controller. Back up the active controller and both bot files, preserving ownership and modes. Record the deployed commit and existing PM2 process name. Keep the existing configuration and the Discord message cache.
2. Disarm Discord decisions using the existing [production cutover shutdown procedure](production-cutover.md#rollback). Drain in-flight reviews and stop the configured PM2 bot. If rolling out the Operations Center native chain in the same window, also drain native writers as directed by its handoff and apply P12, P14, P15, P16 and P19B.1 in that order. Install this controller **after P15** and preferably after the complete chain. On a Crew Center that receives this controller before P15, do a reviewed isolated merge when adding P15. Do not reapply P15's controller hunk to this replacement or discard the rest of P15. The replacement denies every revisionless decision.
3. Verify `check_bot_service stopped` in the [dedicated bot account session](integration-and-release.md#bot-service-context). Replace the backed-up files as the existing service operators. Set the variables below to the verified checkout, installed directories and PM2 entry. Run the website and bot parts on their respective hosts. Take the backup before running the copies. If either installed file has local changes, integrate those changes before copying the candidate.

```sh
# Website operator, while Discord decisions are disarmed.
controller=modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php
cp "$RELEASE_CHECKOUT/integrations/phpvms7/$controller" "$WEB_ROOT/$controller"
php -l "$WEB_ROOT/$controller"
(cd "$WEB_ROOT" && php artisan route:list --path=api/vuscgcustom/pirep-review)
# If configuration was changed, rebuild the existing Laravel config cache.
# Reload PHP-FPM/OPcache using the host's normal procedure if it caches changed PHP.

# Bot operator, while the existing process is stopped.
cp "$RELEASE_CHECKOUT/utils/pirepBridge.js" "$BOT_ROOT/utils/pirepBridge.js"
cp "$RELEASE_CHECKOUT/utils/pendingPireps.js" "$BOT_ROOT/utils/pendingPireps.js"
node --check "$BOT_ROOT/utils/pirepBridge.js"
node --check "$BOT_ROOT/utils/pendingPireps.js"
```

Stop on a failed copy or syntax check. Only with restart approval, use the checked restart in that same account session.

4. Confirm one PM2 instance, the two throttled POST routes, signed status over HTTPS and the authoritative revision. The admin list and detail pages continue to use native review. On a disposable report verify a revisionless refresh, a stale edit, a simultaneous native decision and a training report that can be approved only after its evaluation is recorded. Follow the coordinated training hotfix package when updating an installed site.

A Discord button carries the displayed report ID and revision, including the native `legacy` value for a previously unversioned report. Existing Discord cards without a revision refresh in place on the first authorized click. If a report changed while pending, the refreshed card requires another click. If it was already decided, the card reflects the resolved state. A lost response triggers a signed status read without replaying the decision. The bot does not need its cache to recover an individual button's revision.

## Rollback

Disarm Discord decisions and stop the existing bot. Restore the two backed-up JavaScript files. With shared writers still enabled, restore only the verified **post-P15 containment controller** that rejects revisionless decisions in that configuration. If it is unavailable, keep the revised controller and decision flag disarmed until the correct rollback is prepared. Before Operations Center activation, restore the verified previous controller under the existing gate. Lint the restored files, repeat the route and status checks, reload PHP as needed, and restart the single PM2 process. Leave Discord decisions disarmed. Cards already using the new IDs can be replaced by the current bot or reviewed in Crew Center during rollback. Preserve the database, revision and nonce schema, message cache, PIREPs, accounting and training history. Use the Operations Center handoff for a separately authorized native patch rollback.

## Local verification and remaining release gates

```sh
node --test test/pirepBridge.test.js
bash scripts/test-training-release.sh
# Use the repaired native source, an isolated vendor tree with Illuminate 10.48
# Database, Config, Events and Http, and the pinned Operations Center module tree.
for version in 5.7.44 8.4; do
  bash integrations/phpvms7/tests/pirep-concurrency/run.sh \
    "$REPAIRED_FIXTURE_SITE" "$ILLUMINATE_VENDOR" vuscg-php-mysql:local "$version" \
    "$OPERATIONS_CENTER_CHECKOUT/backend/modules/OperationsCenter"
done
```

| Local check | Result |
| --- | --- |
| Focused Node.js bridge and Discord card suite | 20 passed |
| Training release script, MySQL 5.7.44 and 8.4.13 | 115 passed on each database, zero skipped. The 5.7.44 to 8.4 logical restore checks passed. |
| PHP 8.1.34 syntax and standalone policies | Passed |
| Signed controller and native review accounting fixture | Passed on both database versions |
| Chromium admin list and detail fixture | Passed, including conflict refresh and deliberate native reversal |

The native-source fixture exercises signed approval and rejection, duplicates, Crew Center races, stale edits, HMAC/replay, lock timeouts, native counters, finance, awards, rollback and after-commit notifications on disposable MySQL. The optional pinned Operations Center policy exercises initial enrollment and linked-training holds. These fixtures use synthetic models, data and external delivery. They do not certify installed SmartCARS, P16 movements, additional installed listeners, Discord delivery or the production Training Manager configuration. The available repaired service matched the P12 baseline checksum, and the service-only P12–P16 patch sequence was checked. The complete installed native patch set was unavailable, including the DisposableBasic `Pirep_Filed.php` input needed for the full P14 apply check. Verify the entire installed chain, including P19B.1, before official enablement.

The follow-up flight command compatibility release replaces direct Discord writes for manual filing and aircraft relocation, and retires the Discord jumpseat command. Verify the coordinated release and removal of the bot's native write grants before enabling official Operations Center flight capabilities. [Flight command deployment handoff](discord-flight-command-compatibility.md)
