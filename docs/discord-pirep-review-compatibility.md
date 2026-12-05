# Discord PIREP review with Operations Center 0.4.0

This update pairs the existing Discord review messages with the native revision used by Crew Center. It supports the audited phpVMS concurrency repair before Operations Center flight activation and the same native review contract after the 0.4.0 patch chain. Use Operations Center commit `424c94ed385651b96f81b364f73882d16e5aaead` as the reference. [Native patch order and checksums](https://github.com/JustSeanC/vUSCG-Operations-Center/blob/424c94ed385651b96f81b364f73882d16e5aaead/backend/native-patches/README.md) · [Native integration handoff](https://github.com/JustSeanC/vUSCG-Operations-Center/blob/424c94ed385651b96f81b364f73882d16e5aaead/docs/development/P19B1-NATIVE-FLIGHT-HANDOFF.md)

## Files and prerequisites

| Install location | Source in this repository |
| --- | --- |
| Existing bot directory | [utils/pirepBridge.js](../utils/pirepBridge.js), [utils/pendingPireps.js](../utils/pendingPireps.js) |
| `$WEB_ROOT/modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php` | [VuscgCustom controller](../integrations/phpvms7/modules/VuscgCustom/Http/Controllers/Api/PirepReviewController.php) |

Both sides require the native concurrency repair with `PirepService::VUSCG_REVIEW_PROTOCOL === 1`, `withLockedPirep()`, `reviewRevision()` and `review()`. Confirm the existing concurrency schema includes nullable ASCII binary `CHAR(32)` `pireps.vuscg_review_revision`, the native filing marker and the signed nonce table. There is no new migration or dependency in this update. Continue to use the primary writer for bridge status and review. The bot needs read access to `vuscg_review_revision` alongside its existing projections. [Concurrency schema](../integrations/phpvms7/pirep-concurrency/schema.sql) · [Nonce table](../integrations/phpvms7/bridge-nonces.sql)

Keep the existing HTTPS bridge URL and HMAC secret, throttle, Discord guild, reviewer roles, notifications and Laravel production settings. Production decisions still require both `PIREP_BRIDGE_PRODUCTION_DECISIONS_ENABLED` and the existing release activation record. The update makes no changes to those controls or other feature flags. With Operations Center shared review enabled, the bridge uses its existing TrainingReview policy. Configure `OC_INITIAL_TRAINING_PROGRAM` to the verified initial Training Manager program and confirm the installed training schema. Initial trainees and native training holds on approval go to the Crew Center review workflow. Confirm any locally customized Training Manager gate in the installed application before arming.

## Coordinated installation

1. Verify the exact source and schema on an isolated copy. Confirm the installed review controller has no additional local approval policy. Retain any verified local checks in the reviewed merged controller. Back up the active controller and both bot files, preserving ownership and modes. Record the deployed commit and existing PM2 process name. Keep the existing configuration and the Discord message cache.
2. Disarm Discord decisions using the existing [production cutover shutdown procedure](production-cutover.md#rollback). Drain in-flight reviews and stop the configured PM2 bot. If rolling out the Operations Center native chain in the same window, also drain native writers as directed by its handoff and apply P12, P14, P15, P16 and P19B.1 in that order. Install this controller **after P15** and preferably after the complete chain. On a Crew Center that receives this controller before P15, do a reviewed isolated merge when adding P15. Do not reapply P15's controller hunk to this replacement or discard the rest of P15. The replacement denies every revisionless decision.
3. Replace the backed-up files as the existing service operators. Set the variables below to the verified checkout, installed directories and PM2 entry. Run the website and bot parts on their respective hosts. Take the backup before running the copies. If either installed file has local changes, integrate those changes before copying the candidate.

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
pm2 restart "$PM2_NAME"
pm2 describe "$PM2_NAME"
```

4. Confirm one PM2 instance, the two throttled POST routes, signed status over HTTPS and the authoritative revision. The admin list and detail pages continue to use native review. On a disposable report verify a revisionless button refresh, an edit after display, a simultaneous native decision, and a held training approval. The previous deployment archive is an older release and should not be reapplied wholesale over this controller or the Operations Center native chain. The previous archive's activation tool verifies its original installed-file hashes. Use a separately reviewed manifest and activation procedure for the merged installed source after verifying all writers and the requirements below.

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

Three existing commands still bypass the shared native writer and remain a separate release blocker. Under the P15 grant boundary their native SQL should be denied. Verify those denials and keep the workflows unavailable in Discord until each has a supported replacement. Keep native review and supported filings and staff movement available through Crew Center.

| Command | Incompatible write | Required approved route |
| --- | --- | --- |
| [`/manualpirep`](../commands/manualpirep.js) | Inserts into `pireps` and can write pilot and aircraft locations | Native locked manual filing with scoped disposition and movement |
| [`/moveaircraft`](../commands/moveaircraft.js) | Updates aircraft airport and optionally status directly | Native staff relocation with occupancy and movement checks |
| [`/jumpseat`](../commands/jumpseat.js) | Writes the pilot's airport directly | Native pilot relocation with participant locking and movement tracking |

The compatibility update leaves production decisions and official Operations Center flight capabilities at their existing gate settings.
