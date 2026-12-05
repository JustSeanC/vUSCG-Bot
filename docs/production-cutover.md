# vUSCG production cutover

The package contains the hash-verified phpVMS concurrency and admin UI replacements, the Discord bridge, training and CGAS bot code, the MySQL 5.7.44 migrations, and the cutover tools. All files are pinned by `SHA256SUMS`. It excludes environment files, runtime caches, credentials, test fixtures and notification suppressors. Use the existing production configuration and keep Laravel in `production`. Reviewed PIREP notifications retain their original recipients, settings and send behavior, with the existing after-commit isolation. Release installation leaves Discord PIREP decisions disabled.

For Operations Center 0.4.0, install the revision-aware bridge using the separate compatibility handoff. Applying this older ZIP over the new bridge or the Operations Center native patch chain can restore incompatible source. [Discord PIREP review compatibility](discord-pirep-review-compatibility.md)

## Confirm before entering the maintenance window

- Match the installed phpVMS 7 source against the checked hashes in `site-files.tsv`. The installer accepts the original audited files and the preceding concurrency candidate. A locally modified file needs a reviewed merge and package rebuild. Use Laravel 10.48, PHP 8.1 or newer, MySQL 5.7.44, and a Node.js 24 PM2 fork-mode app running `index.js` from its existing directory. Retain the actual theme, routes and module providers.
- Identify every running or automatically restarted old bot across PM2, hosts, containers and cron. Stop all copies except the one managed by these commands. The bot tool verifies a single matching PM2 entry on its own host and waits for the prior PID to exit. A second host running unrelated legacy code cannot be detected or stopped by PM2 on this host.
- Confirm maintenance control over phpVMS requests, ACARS, cron, queues and other writers. Record counts for pilots, PIREPs, ledger and award rows, training records and CGAS completions. Verify the DBA recovery procedure before starting. The SQL installer takes a protected compressed dump before DDL and refuses to proceed if the dump fails. Its MySQL login path needs rights for the schema inventory, migrations, and dump of events, routines and triggers.
- Keep `PIREP_BRIDGE_PRODUCTION_DECISIONS_ENABLED=false` during install. Keep `VUSCG_QUALIFICATION_SYNC_ENABLED`, `VUSCG_TYPE_RATING_SYNC_ENABLED`, `VUSCG_IP_ROLE_SYNC_ENABLED`, `VUSCG_TRAINEE_RATING_SYNC_ENABLED` and `TRAINING_GRADUATION_ENABLED` disabled. Preserve existing notification configuration. No training imports, new awards, role grants or historical CGAS campaigns are run by this release.

## Installation

Extract the ZIP on each authorized host. Run the tools as the existing website or bot operator so permissions match. Use the same dedicated state directory for each invocation on a host. If website and bot run on separate hosts, use their respective local paths and coordinate the window. The bot’s backup directory must be on the same filesystem as the bot for dependency directory swaps. Backups must be outside either application’s served tree.

~~~sh
# Set these to your verified production paths, PM2 entry and MySQL client login path.
RELEASE="$HOME/vuscg-pirep-production-v1"
WEB_ROOT='/absolute/path/to/installed/phpvms'
BOT_ROOT='/absolute/path/to/existing/bot'
PM2_NAME='existing-pm2-app-name'
DB_LOGIN='existing-mysql-login-path'
DB_NAME='verified-phpvms-database'
STATE="$HOME/vuscg-cutover-state"
install -d -m 700 "$STATE"
(cd "$RELEASE" && sha256sum -c SHA256SUMS)
bash "$RELEASE/bin/website.sh" precheck "$WEB_ROOT" "$STATE"

# Disable competing bot starters, PHP jobs and scheduled writers before DDL.
VUSCG_BOT_INVENTORY_CONFIRMED=1 bash "$RELEASE/bin/bot.sh" stop "$BOT_ROOT" "$PM2_NAME" "$STATE"
(cd "$WEB_ROOT" && php artisan down)

# Uses SET SESSION only. Saves database.sql.gz before applying any additive migration.
VUSCG_WRITERS_PAUSED=1 bash "$RELEASE/bin/database.sh" apply "$DB_LOGIN" "$DB_NAME" "$STATE"
bash "$RELEASE/bin/database.sh" verify "$DB_LOGIN" "$DB_NAME"

# Backs up every file selected for replacement and verifies Laravel and compiled Blade.
bash "$RELEASE/bin/website.sh" apply "$WEB_ROOT" "$STATE"

# Backs up the bot files, dependencies and Discord command definitions.
VUSCG_BOT_INVENTORY_CONFIRMED=1 bash "$RELEASE/bin/bot.sh" apply "$BOT_ROOT" "$PM2_NAME" "$STATE"

# Reload PHP-FPM/OPcache and relevant workers using your hosting procedure if required.
(cd "$WEB_ROOT" && php artisan up)
~~~

Save the printed website, database and bot backup paths. The migration script keeps preexisting data, skips recognized additive changes, uses the guarded MySQL 5.7 files for 004–006, and rejects partial schemas. Migration 007 is included for separately approved future native synchronization and is skipped during this cutover. Preserve existing CGAS configuration, database rows and on-disk bot caches. The bot installs dependencies and validates the candidate before replacing its files. Guild command registration retains unrelated commands and retires `/promote`. Rollback restores command definitions. Discord may recreate removed command IDs, so review any guild permission overrides tied to those IDs.

## Short PIREP activation

Confirm the installed authenticated admin UI sends the revision, and confirm ACARS, DisposableBasic and additional installed PIREP writers use the shared transaction. Verify finance and award listeners use the same writer connection. The local check verifies the source and boot configuration. It cannot inventory code or workers that were not supplied. If the existing VuscgCustom API does not already register these endpoints, merge this group into the active module API file without replacing the file. Verify the provider’s prefix and middleware on the installed site.

~~~php
Route::prefix('pirep-review')->middleware('throttle:30,1')->group(function () {
    Route::post('/decision', 'PirepReviewController@decision');
    Route::post('/status', 'PirepReviewController@status');
});
~~~

Verify the application's registered routes, HTTPS and signed status requests. Keep the existing production bridge secret on both applications. To enable decisions, set `PIREP_BRIDGE_PRODUCTION_DECISIONS_ENABLED=true` in the website's existing environment. Then run the following (only after confirming the installed writer and listener conditions).

~~~sh
VUSCG_WRITERS_VERIFIED=1 bash "$RELEASE/bin/website.sh" activate "$WEB_ROOT" "$STATE"
~~~

Activation requires the production environment, exact deployed files, the native review protocol, the expected throttled routes, the existing signed secret, and an on-disk activation record. The production flag alone leaves decisions closed. The code reads the activation record on each decision so removal disarms it independently of cached Laravel environment settings. Smoke-test a signed status read, a disposable native admin conflict, and one operator-approved low-volume PIREP if arming. Compare the corresponding pilot, aircraft, ledger and award changes, and watch PHP/PM2 logs before reopening all scheduled writers.

## Rollback

Immediately disarm decisions. Pause writers and put the site in maintenance mode. Use the actual backup directories printed during installation.

~~~sh
bash "$RELEASE/bin/website.sh" disable "$WEB_ROOT" "$STATE"
VUSCG_BOT_INVENTORY_CONFIRMED=1 bash "$RELEASE/bin/bot.sh" stop "$BOT_ROOT" "$PM2_NAME" "$STATE"
(cd "$WEB_ROOT" && php artisan down)

bash "$RELEASE/bin/website.sh" rollback "$WEB_ROOT" "$WEBSITE_BACKUP"
VUSCG_BOT_INVENTORY_CONFIRMED=1 bash "$RELEASE/bin/bot.sh" rollback "$BOT_ROOT" "$BOT_BACKUP"

# Reset the production PIREP flag to false in the existing website environment.
# Reload PHP-FPM/OPcache and inspect the restored state before bringing the site back.
(cd "$WEB_ROOT" && php artisan up)

# Resume only after verifying this restored bot has no legacy direct-SQL approval path.
VUSCG_BOT_INVENTORY_CONFIRMED=1 VUSCG_RESUME_REVIEWED_BOT=1 \
  bash "$RELEASE/bin/bot.sh" rollback "$BOT_ROOT" "$BOT_BACKUP"
~~~

Site and bot tools attempt to restore their backups automatically if file installation fails. Bot rollback also restores the guild command snapshot and leaves the restored bot stopped by default. Database changes and post-cutover records are retained. Never replay the full SQL dump over the current database as a routine rollback. Reconcile already committed flight accounting, awards or notifications using the recorded PIREP IDs and a DBA-approved plan.

## Remaining production checks

The complete installed application and process inventory were unavailable when the package was assembled. If actual source hashes differ, review the changed files before replacing them. Production Discord approvals require the installed writer/listener audit and route checks described above. Real production notification delivery, installed finance and award implementations, the actual database backup privileges, and the hosting process configuration have not been verified by the local checks. Existing holds on mapped native qualification, trainee rating, IP role synchronization and Discord graduation remain in force.


## Checks completed on disposable fixtures

The existing release regression suite passed all 95 tests on both MySQL 5.7.44 and 8.4.13, with PHP 8.1 lint and policy checks. The production SQL installer applied twice against a disposable MySQL 5.7.44 instance and preserved the seeded pilot, aircraft, PIREP, finance, award and CGAS rows. Both backup archives decompressed successfully. The website and bot cutover tools also passed offline failure and rollback checks using simulated Artisan, PM2 and Discord responses. These checks did not access the installed website, database, PM2 instance or Discord guild.
