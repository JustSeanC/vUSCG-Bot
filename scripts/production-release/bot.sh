#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
[[ $# == 4 ]] || die 'Usage: bot.sh stop|apply|rollback BOT_ROOT PM2_NAME STATE_DIR_OR_BACKUP'
operation=$1
target=$(realpath "$2")
name=$3
argument=$4
outside_target "$release_dir"
[[ -f $target/index.js && $name =~ ^[a-zA-Z0-9_.-]+$ ]] || die 'Provide the existing bot directory and PM2 application name.'
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || die 'Use Node.js 24, the release test target.'
[[ ${VUSCG_BOT_INVENTORY_CONFIRMED:-} == 1 ]] ||
  die 'Confirm there is no other bot instance, host or automatic starter before this cutover.'
case "$operation" in
  rollback) lock_cutover "$(dirname "$(realpath "$argument")")"; read_backup "$argument" ;;
  apply|stop) lock_cutover "$argument" ;;
  *) die 'Unknown Discord bot release action.' ;;
esac

control() { node "$release_dir/bin/pm2-control.js" "$1" "$target" "$name" "${backup:-}" "${id:-}"; }
id=$(node "$release_dir/bin/pm2-control.js" id "$target" "$name")

stop_existing() {
  local previous_pid attempt
  previous_pid=$(control pid)
  if [[ $previous_pid == 0 ]] && control stopped; then return 0; fi
  pm2 stop "$id" 9>&- >/dev/null || return 1
  control stopped || return 1
  if [[ $previous_pid =~ ^[1-9][0-9]*$ ]]; then
    for attempt in {1..15}; do
      if ! kill -0 "$previous_pid" 2>/dev/null; then return 0; fi
      sleep 1
    done
    printf '%s\n' 'The prior bot PID is still present. Stop the leftover worker before continuing.' >&2
    return 1
  fi
}

restart_existing() {
  local first second
  control stopped || return 1
  pm2 restart "$id" 9>&- >/dev/null || return 1
  first=$(control online) || return 1
  sleep 3
  second=$(control online) || return 1
  [[ $first == "$second" ]]
}

restore_bot() {
  # Keep the process stopped until code, dependency tree and command registry agree.
  stop_existing || return 1
  restore_files || return 1
  if [[ -d $backup/old-node_modules ]]; then
    mkdir -p -- "$backup/restored-new"
    if [[ -e $target/node_modules ]]; then
      retired=$(mktemp -d "$backup/restored-new/modules.XXXXXXXX") || return 1
      mv -T -- "$target/node_modules" "$retired/node_modules" || return 1
    fi
    mv -T -- "$backup/old-node_modules" "$target/node_modules" || return 1
  fi
  if [[ -f $backup/registration-attempted ]]; then
    control restore || return 1
    rm -f -- "$backup/registration-attempted" || return 1
  fi
}

case "$operation" in
  stop)
    stop_existing
    printf '%s\n' 'Existing PM2 bot is stopped.'
    ;;
  rollback)
    restore_bot
    if [[ ${VUSCG_RESUME_REVIEWED_BOT:-} == 1 ]]; then
      control ready
      restart_existing
    else
      printf '%s\n' 'Previous bot restored and held stopped. Verify it cannot issue legacy direct-SQL PIREP decisions before resuming.'
    fi
    ;;
  apply)
    verify_package
    control ready
    check_path node_modules
    [[ -d $target/node_modules ]] || die 'The existing bot dependencies are required for rollback.'
    start_backup "$argument" discord
    [[ $(stat -c %d "$target") == "$(stat -c %d "$backup")" ]] ||
      die 'Use a private cutover directory on the same filesystem as the bot for atomic dependency swaps.'
    cp -r -- "$release_dir/bot" "$backup/staged"
    (cd "$backup/staged" && npm ci --omit=dev && npm run check)
    (cd "$backup/staged" && node deploy-commands.js --print) > "$backup/new-commands.json"
    stop_existing
    while IFS=$'\t' read -r path mode; do
      [[ $mode == preserve && -f $target/$path ]] && continue
      backup_file "$path"
    done < "$release_dir/bot-files.tsv"
    control snapshot
    on_error() {
      trap - ERR INT TERM
      printf '%s\n' 'Bot cutover failed. Restoring files and the previous Discord commands.' >&2
      restore_bot || printf '%s\n' "Run bot.sh rollback using $backup before resuming." >&2
      exit 1
    }
    trap on_error ERR INT TERM
    while IFS=$'\t' read -r status path; do
      replace_file "$backup/staged/$path" "$path"
    done < "$backup/touched.tsv"
    mv -T -- "$target/node_modules" "$backup/old-node_modules"
    mv -T -- "$backup/staged/node_modules" "$target/node_modules"
    touch "$backup/registration-attempted"
    control publish
    restart_existing
    trap - ERR INT TERM
    printf '%s\n' 'New bot is online in the existing PM2 entry. Check Discord readiness and the configured guild.'
    ;;
esac
