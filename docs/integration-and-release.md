# Bot integration and release checklist

Use the [shared development register](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/2) for the current scope, ownership and approvals. Harbormaster records the paired commit IDs and evidence there. Keep operational credentials and real user data out of receipts.

## Where changes go

| Repository | Shared development | Deployed source |
| --- | --- | --- |
| Operations Center | `dev` | `production` |
| Discord bot | `dev-0.7.0` until a qualified transition to `dev` | `main` after deployment history and automation are reconciled |

The target is one integrated development branch and one deployed branch per repository. For now, retain bot `dev-0.6.0` as the deployed-compatible maintenance reference. Verify the running commit independently. Neither the default branch nor a branch name proves what is running. Use the [dedicated account procedure](#bot-service-context) for bot operations.

### Bot branch transition

- [ ] Inventory incoming PRs and fork bases, rules, CI filters, service hooks, deployment scripts, external runners, paired references, contributor checkouts and recovery anchors. Confirm branch updates cannot trigger an unintended deployment. The [training workflow](../.github/workflows/training-system.yml) filters pushes to `main` and historical training branches and PRs into `main`. Neither development name currently starts that workflow.
- [ ] After consumers are ready, verify the shared tip again. Qualify `dev` at that exact source, migrate PR bases, tracking branches, procedures and validation inputs, and verify the same tree and checks before retiring the old name. Stop on divergent source or a remaining dependency. Keep the prior source recoverable through the switch.
- [ ] Reconcile `main` separately with Sean's approval. Preserve deployment history, the exact accepted deployed tree, the previous rollback target and worker safety. Retire the maintenance exception only after confirming all consumers have migrated.

## Bot service context

The operating account is a locked, non-login account with its own systemd-managed PM2 daemon. The owner reported a single working instance after the December 15, 2026 move. Recheck the installed SHA and service identity at the next approved window. Leave the disabled legacy root service and its retained files untouched. Never use the old [deploy helper](../deploy.sh), which changes the checkout and restarts the old process. Do not use a package worker account or store package keys with the bot.

**Before maintenance.** Use the operator's protected inventory for the account (`BOT_USER`), service unit (`BOT_UNIT`), working directory (`BOT_ROOT`), pinned Node 24 binary directory (`NODE_BIN`), exact version including the leading v (`NODE_VERSION`), PM2 home (`PM2_HOME`) and existing app name (`PM2_NAME`). Keep those values off GitHub. Use the operator's approved run-as procedure for that account with its own home, a clean environment, the approved PM2 executable and the reviewed release checkout (absolute `RELEASE_CHECKOUT`). Do not enable interactive login. In the same Bash session, verify the existing context before using PM2.

```bash
check_bot_service() {
    local daemon state="${1:?choose online or stopped}"
    case "$state" in online|stopped) ;; *) return 1 ;; esac
    [[ -n ${BOT_USER:-} && $(id -u) != 0 && $(id -un) == "$BOT_USER" ]] &&
    [[ ${BOT_ROOT:-} == /* && ${NODE_BIN:-} == /* && ${PM2_HOME:-} == /* ]] &&
    [[ ${RELEASE_CHECKOUT:-} == /* && -n ${BOT_UNIT:-} && -n ${PM2_NAME:-} && ${NODE_VERSION:-} == v24.* ]] &&
    systemctl is-active --quiet "$BOT_UNIT" &&
    [[ $(systemctl show -p User --value "$BOT_UNIT") == "$BOT_USER" ]] &&
    [[ -O "$PM2_HOME" && -O "$PM2_HOME/rpc.sock" && -S "$PM2_HOME/rpc.sock" ]] &&
    [[ -r "$PM2_HOME/pm2.pid" ]] &&
    daemon=$(systemctl show -p MainPID --value "$BOT_UNIT") &&
    [[ $daemon =~ ^[1-9][0-9]*$ && $(cat "$PM2_HOME/pm2.pid") == "$daemon" ]] &&
    [[ $(command -v node) == "$NODE_BIN/node" && $(node --version) == "$NODE_VERSION" ]] &&
    node "$RELEASE_CHECKOUT/scripts/production-release/pm2-control.js" "$state" "$BOT_ROOT" "$PM2_NAME" ||
    { echo "STOP. Check service account, supervisor, Node runtime and app identity." >&2; return 1; }
}
export PM2_HOME
export PATH="${NODE_BIN:?missing approved Node directory}:$PATH"
check_bot_service online
```

A successful online check prints one PID for the expected single fork of `index.js`. Stop on mismatch, an unexpected second starter, a changed checkout or an unverifiable backup. Never start another PM2 daemon to fix a failed check. Keep raw PM2 output and environment values private.

**Approved restart only.** Drain writers and stop the verified entry under the release-specific procedure. Before file replacement, require `check_bot_service stopped`. Preserve configuration, caches, lockfile and rollback material. After the approved replacement and offline checks, resume the existing entry once.

```bash
check_bot_service stopped && pm2 restart "$PM2_NAME" && check_bot_service online
```

Confirm Discord readiness, one stable instance and no restart loop before releasing the hold. If the result is uncertain, inspect the existing instance before retrying. On failure keep writers paused and restore the prior approved files, dependencies and configuration under the same account according to the release plan. Verify one healthy instance before reopening. Returning to the retired service requires a separate decision. A restart does not authorize guild registration, delivery, schema changes or activation.

### Pickles release activity

Follow [Sean’s numbering directive](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/2#issuecomment-8207086807) from the last verified release of each component. Track Pickles, Crew Center and desktop separately in the release handoff. Crew Center has one version covering website, backend and API, even when only one changes. Preserve published history and leave unchanged components at their existing versions.

| Change | Next Pickles release | Example |
| --- | --- | --- |
| Major release | Increment N in `0.N.0`, reset the last number to zero and drop any suffix. | `0.7.2b` → `0.8.0` |
| Feature or minor edit | Increment M in `0.N.M` starting at 1 and drop any suffix. | `0.7.1e` → `0.7.2` |
| Emergency correction restoring intended behavior | Keep the numeric release and advance a single lowercase letter from `a` through `z`. | `0.7.2` → `0.7.2a` → `0.7.2b` |

1. At bot release freeze, set `version` in [utils/botRelease.js](../utils/botRelease.js) to the approved public number without a leading `v`. This is the single source for [#78](https://github.com/JustSeanC/vUSCG-Operations-Center/issues/78). Leave the npm package version independent.
2. Run `node --test test/botRelease.test.js` before the full checks. Include the metadata with `index.js` in the same verified release and backup. Compare `node -p "require('./utils/botRelease').version"` in the verified checkout with the approved number. No registration or feature changes are needed.
3. After the approved restart, confirm one healthy instance and check **Watching vUSCG • Bot v** followed by that number on Pickles’ Discord profile. Check again after a reconnect. If the label differs, hold acceptance and verify the installed source and active process before retrying. The activity alone cannot verify the installed commit.
4. On rollback, restore the prior release as a unit and verify its activity after restart. For a return to v0.7.1e, restore the old entry point and remove the newly added metadata file through the verified rollback procedure. That release has no version activity.

### Legacy backup reference

[Bot #42](https://github.com/JustSeanC/vUSCG-Bot/issues/42) remains open for private operator evidence. The [old script](https://github.com/JustSeanC/vUSCG-Bot/blob/122954ce308af945dd66083d9aaa2b6830454299/dbBackup.js) exported only `aircraft`, `pireps` and `users` from one configured database, sent the ZIP to Discord and aged local files after three days. Its [in-process timer](https://github.com/JustSeanC/vUSCG-Bot/commit/16734faa0439858aa6267236f664fcd350f2d6cd) targeted 03:00 host time with a UTC day marker. [Timer removal](https://github.com/JustSeanC/vUSCG-Bot/commit/4f52f9f10e851cd5ff57943b4726b5f92e6a0386) in September 2025 and [file removal](https://github.com/JustSeanC/vUSCG-Bot/commit/ac6b3bdb5cd22a46cd64e8f29d8b86d95719833c) in January 2026 predate the account move. No recurring replacement was found in repository history. The script caught errors, so a date marker or clean process exit cannot prove a successful backup.

1. Leave the legacy cron entry unchanged. Do not restore the script, redirect it to the new account, grant backup privileges to the bot or schedule the release database installer. That installer changes schema.
2. Have the operator privately identify the cron owner, actual schedule and time zone, intended schemas, last verified successful job, retention and current independent backup owner. Match protected job receipts to existing artifacts and recovery points for each schema, including dependent Operations Center data. The old timer does not establish the external schedule.
3. Require a matching isolated restore receipt or separately authorize a private restore with writers, scheduled jobs and network delivery disabled. Check integrity, related records, representative counts and measured recovery time. Escalate missing, stale or unverified coverage to Sean. Request separate approval to retire the exact stale entry only after coverage is proven. Preserve a protected rollback copy of the original schedule.

## Contributor handoff

Include the issue, exact base and tip, qualification evidence, outstanding checks and known branch dependencies in every PR. Sean delegates final retirement decisions to Harbormaster. Notify contributors as a courtesy. Contributor permission and acknowledgments are optional. Preserve `dev-0.7.0`, the deployed-compatible `dev-0.6.0` anchor and protected `main` under the operational boundaries above.

1. Fetch current refs. Verify all release-bound work is integrated and that the entire contributor tip and history are retained in shared development, the deployed branch or an approved immutable archive. Check recovery by exact SHA and preserve qualification evidence and rollback anchors.
2. Check open and stacked PRs, assignments, worktrees, unpublished work, upstreams, jobs, automation and deployment consumers. Migrate any dependence on the remote name. Preserve local work and evidence. Retain unresolved branches with an owner, reason and observable exit condition.
3. Once verified, retire only the unchanged remote name using an exact expected-head guard. Confirm remote absence and retained history. Apply this to previously held names too. A pending human check can continue from preserved evidence.

Include the [shared scorecard](https://github.com/JustSeanC/vUSCG-Operations-Center/blob/dev/docs/development/PARALLEL-DEVELOPMENT.md#repository-scorecard) in substantive updates. Report shared heads, removed and remaining branches, exceptions, contributor dependencies, issues reviewed, closed and remaining, and release-specific blockers. Close issues with linked evidence when their criteria are met. Keep unresolved defects open and general acceptance in the shared register. Avoid additional checkpoints just for reporting.

## Before final qualification

- [ ] Account for every in-scope workstream and explicitly resolve deferrals with the owner. Integrate all release-bound code into the shared pair. Reconcile migrations, grants, role checks, signed contracts, configuration, retries, worker compatibility and documentation. Verify no required change exists only on a temporary ref.
- [ ] Preserve contributor history, qualification receipts and rollback anchors. Retire redundant remote refs after the checks above. Record each remaining active dependency or owner-approved exception.
- [ ] Qualify the exact clean integrated pair. Record source, dependency pins, tests, original failures, repairs and skips. Include disposable database and signed application fixtures where affected. Record installed, operational and human checks separately. Requalify affected checks after any code change.

## Before release

- [ ] After all required engineering, installed, operational and owner acceptance passes, freeze the exact pair, preserve immutable release references and evidence, and obtain Sean's release authorization.
- [ ] Follow the approved version-specific deployment procedure. Preserve protected backups, the prior source, one active worker, feature state and rollback capability. Verify installed source and published artifacts. Promote only the accepted qualified source under explicit branch approval. Do not introduce functional changes during promotion.
- [ ] Record the actual deployment, activation boundaries and rollback reference. Reconcile development before starting the next cycle. Command registration, live sends, award delivery and feature activation require their own authorization.
