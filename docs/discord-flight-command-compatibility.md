# Existing Discord flight commands with Operations Center 0.4.0

This release keeps `/moveaircraft` and `/manualpirep` in Discord. Their writes use the shared native writer. The next approved guild registration removes `/jumpseat`. Crew Center pilot relocation stays available through its existing authorized routes. [Operations Center 0.4.0 native handoff](https://github.com/JustSeanC/vUSCG-Operations-Center/blob/424c94ed385651b96f81b364f73882d16e5aaead/docs/development/P19B1-NATIVE-FLIGHT-HANDOFF.md)

## R04 increment for an already installed bridge

Every eligible linked pilot can use `/manualpirep` to file their own flight, use the same airport at both ends, and report a departure independently of the pilot's and aircraft's current locations. The shared writer still verifies pilot and aircraft eligibility, occupancy, duplicate checks, and training review. The native departure settings continue to govern tracked flights. Ordinary self-filing retains its relocation choice.

`/manualpirep pilot:4201` files for the pilot with that numeric ID after verifying the caller's current Discord Command Staff role and approved native role. Administrative filing leaves both participants at their current locations through immediate or delayed acceptance. Omit `relocate` or set it to No.

For an installation that already runs the Sequence 8 bridge, the Crew Center increment has two files, `config/vuscg_discord_flight.php` and `modules/VuscgCustom/Services/DiscordFlightCommands.php`. Match the installed originals against the known-good deployment or review any local differences before replacing them. Back up both files and the existing effective config and cache state. For vUSCG, set `VUSCG_DISCORD_MANUAL_ADMIN_ROLE_IDS=1` in protected Laravel configuration. The empty default denies administrative requests. Keep the existing signing keys, feature gates, route group, movement patch, schema and grants. Validate PHP syntax, refresh Laravel configuration using the site's standard cache mode, verify all four existing signed routes, and prove that the installed bot still works before promoting the bot commit.

Use the approved exact source and the [dedicated bot service procedure](integration-and-release.md#bot-service-context). Do not run the legacy deploy helper. Roll back administrative filing by clearing the configured administrative role IDs and refreshing the config cache. To roll back the code as well, restore the previous approved bot commit and guild command definition before restoring the two Crew Center files. Keep the receipt table and existing native movement wrapper so a pending staff filing still suppresses movement when accepted.

## Behavior and policy

For `/manualpirep`, `/moveaircraft` and `/location`, match the full registration first, ignoring case. Only a numeric tail can add or drop one leading C. Preserve every digit. If the best match has duplicate rows, stop. Never fall back from an exact match because of status or permissions.

The bot sends one signed write with the registration as entered, trimmed and uppercased. Deploy the compatible Crew Center writer before advertising the shortcut. New commits include the resolved `outcome.registration` for replies and notices. Earlier receipts still use the requested registration. A mismatched result follows the existing status check without retrying the write.

- **Aircraft relocation.** Command Staff and Instructor Pilot roles are fetched from Discord for each request. Crew Center checks the linked account against the configured existing native staff roles, then uses `LegacyAuthority::moveAircraft()` to lock the tail, check native and Operations Center occupancy, and record intentional location changes in the movement generation. An optional A/M/S/R/C status is updated in the same transaction. The ferry notice and response use the committed receipt.
- **Manual filing.** The signed Discord identity resolves to one verified phpVMS account link. Native account eligibility, current airline, Active aircraft availability, native allowed subfleets and type ratings, required PIREP fields and native duplicate policy apply. The report uses the native Manual source and native submission service. Initial trainees stay pending, known training holds follow Crew Center policy, and an ordinary pilot receives automatic acceptance only when the native rank permits it. Manual filing writes no simulator telemetry. The response and flight log report the native ID, filing state, credit and movement.
- **Movement and past behavior.** The old command wrote both locations at filing, even while a report was pending. The shared writer applies `relocate:true` through native acceptance and may hold either participant's movement independently if newer use or movement takes precedence. `relocate:false` persists with the report and suppresses its movement without suppressing native credit, including after later staff approval. Retired and scrapped aircraft cannot be moved by a report. Native manual filing exposes Active aircraft only, so Discord no longer files against inactive tails. A staff relocation may still set availability or move an unoccupied tail. The user-selected flight time and distance limits are 1–2,000 minutes and 0–5,000 NM for an explicit override. Distance can be calculated from local airport coordinates.
- **Recovery.** Each mutation stores its request ID, payload digest, resolved native actor and result with the native transaction. Signed status uses the same request ID and body with a new nonce. On an uncertain result, the bot checks status once and does not resubmit. If the status is inconclusive, staff should check Crew Center before creating a new interaction. The receipt describes the original committed action, so a later native review can change the current report state. Keep receipts as long as the related PIREP or command can be reconciled.

## Files and grants

Install the following items from the same bot commit.

| Purpose | Source and deployment target |
| --- | --- |
| Bot runtime | Deploy `commands/manualpirep.js`, `commands/moveaircraft.js`, `utils/flightCommandBridge.js`, `index.js`, `commands/index.js`, `commands/metadata.js`, and `deploy-commands.js`. Remove `commands/jumpseat.js`. |
| VuscgCustom | Copy `integrations/phpvms7/modules/VuscgCustom/Http/Controllers/Api/DiscordFlightController.php` and `integrations/phpvms7/modules/VuscgCustom/Services/DiscordFlight{Commands,Movement}.php` under the installed `modules/VuscgCustom` at the same relative paths. |
| Config and routes | Copy [vuscg_discord_flight.php](../integrations/phpvms7/config/vuscg_discord_flight.php) into Laravel's `config/`. Merge all four [routes](../integrations/phpvms7/discord-flight/routes.php) into the active VuscgCustom API route file beneath the existing `/api/vuscgcustom` prefix. Keep route throttling and HTTPS. |
| Database | Apply [discord-flight-receipts.sql](../integrations/phpvms7/discord-flight-receipts.sql) to the existing primary phpVMS database. It creates one additive InnoDB table and is repeatable. Verify the installed definition and retain existing [nonce storage](../integrations/phpvms7/bridge-nonces.sql) and `discord_links`. |
| Review and movement | Keep the existing revision-aware VuscgCustom controller. After the qualified Operations Center native patch chain, apply the small [native movement patch](../integrations/phpvms7/discord-flight/native-movement.patch) to `app/Services/PirepService.php`. It routes the four existing native movement decisions through a wrapper that honors the saved manual relocation choice and preserves aircraft fuel when a Discord report has no fuel measurements. The wrapper delegates eligible movements to the existing MovementGuard and leaves credit calculation to the native service. |

The native Laravel writer needs `SELECT, INSERT, UPDATE` on `vuscg_discord_flight_receipts`, `SELECT` on `discord_links` and the existing nonce, native filing and Operations Center grants. Keep existing nonce pruning and staff-role table access. Prefer exact table grants if not already covered. Recalculate Operations Center's approved native-grant digest only if actual grants changed, using its documented verification procedure. Preserve the separate observer and Discord accounts. The Discord account does not need mutation privileges on `pireps`, `users`, `aircraft`, or the receipt table for these commands. Inventory other bot writers and schedule their separate containment before removing grants they use. Never widen grants as a fallback.

On both hosts configure distinct 64-character lowercase hex secrets `DISCORD_MANUAL_PIREP_SECRET` and `DISCORD_MOVE_AIRCRAFT_SECRET`, each different from the existing review secret. Keep `PIREP_BRIDGE_URL` and existing role, guild and notification configuration. On Crew Center verify `VUSCG_DISCORD_RELOCATOR_ROLE_IDS` against the installed roles and current staff mappings. Use a comma-separated list of approved native IDs with coverage for both Discord staff roles. Choose the approved one-to-four-digit `VUSCG_DISCORD_MANUAL_FLIGHT_NUMBER` after reviewing local flight-number and duplicate conventions. Required native custom fields unavailable in the existing slash options block filing. Resolve them with the installation owner before activation. `VUSCG_DISCORD_FLIGHT_ENABLED` defaults to false and requires the qualified native movement authority and this patch's protocol marker. Operations Center and PIREP review retain their separate gates.

## Coordinated cutover

1. In a disposable installation, verify phpVMS and Operations Center source hashes, approved roles, unique account links, native Rank/Training Manager policy, custom PIREP fields and grant fingerprints. Exercise both commands and the existing revision-aware review. Back up the native service, VuscgCustom routes/config, bot files, and database before the approved maintenance window.
2. Keep the old production software in place until the window. Drain Discord and native flight writers, disarm Discord decision and flight gates, and stop the existing PM2 bot. Install the qualified native chain and revision-aware review controller in their documented order. The flight command routes are separate from the revision-aware review routes. Never reapply P15 over the revised controller. [Revision-aware review handoff](discord-pirep-review-compatibility.md)
3. Apply the receipt schema, install the PHP files and route group, then check and apply the movement patch on top of native P16. P19B.1 does not change this service. Check and lint using the existing website operator and DBA context. Use the verified checkout and local service paths.

```sh
mysql --login-path="$DB_LOGIN" "$PHPVMS_DB" < "$RELEASE_CHECKOUT/integrations/phpvms7/discord-flight-receipts.sql"
(cd "$WEB_ROOT" && git apply --check "$RELEASE_CHECKOUT/integrations/phpvms7/discord-flight/native-movement.patch")
(cd "$WEB_ROOT" && git apply "$RELEASE_CHECKOUT/integrations/phpvms7/discord-flight/native-movement.patch")
php -l "$WEB_ROOT/app/Services/PirepService.php"
php -l "$WEB_ROOT/modules/VuscgCustom/Http/Controllers/Api/DiscordFlightController.php"
php -l "$WEB_ROOT/modules/VuscgCustom/Services/DiscordFlightCommands.php"
php -l "$WEB_ROOT/modules/VuscgCustom/Services/DiscordFlightMovement.php"
(cd "$WEB_ROOT" && php artisan config:cache && php artisan route:list --path=api/vuscgcustom/discord-flight)
```

4. Require `check_bot_service stopped` in the [dedicated account session](integration-and-release.md#bot-service-context) before replacing bot files. Preserve runtime files and environments. Check syntax and preview definitions in the approved window. Registration uses the full guild command definition and retires the old command ID. If inventory finds an earlier global `/jumpseat`, remove that specific stale registration separately. Confirm one PM2 instance and reload the website workers according to the installed hosting procedure.

```sh
(cd "$BOT_ROOT" && npm run check && node deploy-commands.js --print)
```

Stop on failure or unexpected command changes. Register with `node deploy-commands.js` from the approved bot directory only with separate guild authorization. Use the checked restart in the same account session only after restart approval.

5. Verify HTTPS routes and grants on the approved installation, then enable the command flag only when the native shared authority is verified and enabled under its separate controls. Verify invalid and valid signing, staff relocation, duplicate receipts, ordinary auto-approval, initial-training holds, and delayed review after a staff move. The old package's hash-locked activation tool applies to its original files. Review the merged release manifest through the owner-approved process.

## Rollback

Disable `VUSCG_DISCORD_FLIGHT_ENABLED`, rebuild the config cache, and stop the single bot during rollback. Preserve receipts and existing reports and leave the native movement wrapper in place while a saved `relocate:false` can still affect a later review. If the wrapper must be removed, keep these reports held until reviewed. Keep the shared authority and revision-aware review intact. A rollback that restores the old raw-writing bot also restores incompatible commands, so keep that bot stopped under the shared authority and retain the current guild command set. Committed native movements and credits remain recorded.

## Local validation

Run `bash scripts/test-training-release.sh` and the existing review fixture. For the flight command fixture, prepare a disposable native source tree with the repaired native PirepService and the P12–P16 service changes, apply the movement patch, and point the runner to the pinned Operations Center module and isolated Illuminate vendor directory.

```sh
bash integrations/phpvms7/tests/pirep-concurrency/run.sh \
  "$PATCHED_NATIVE_FIXTURE" "$ILLUMINATE_VENDOR" vuscg-php-mysql:local 5.7.44 \
  "$OPERATIONS_CENTER_CHECKOUT/backend/modules/OperationsCenter" DiscordFlightFixture.php
```

The training matrix passed 118 tests each on MySQL 5.7.44 and 8.4.13 with zero skips, including the logical restore and PHP 8.1 syntax and policy checks. The signed native filing and movement fixture passed on both versions. The revision-aware native review fixture passed on MySQL 5.7.44.

Fixture validation uses synthetic accounts, schemas and recipients. Installed SmartCARS, production grant fingerprints, notification listeners, role mappings, custom fields, fleet eligibility, and production routes still require installed verification.
