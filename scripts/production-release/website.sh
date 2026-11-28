#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
[[ $# == 3 ]] || die 'Usage: website.sh precheck|apply|rollback|activate|disable WEB_ROOT STATE_DIR_OR_BACKUP'
operation=$1
target=$(realpath "$2")
outside_target "$release_dir"
marker=storage/app/vuscg-pirep-production
[[ -f $target/artisan && -f $target/bootstrap/app.php ]] || die 'Expected a phpVMS Laravel application root.'
check_path "$marker"
case "$operation" in
  rollback) lock_cutover "$(dirname "$(realpath "$3")")"; read_backup "$3" ;;
  precheck|apply|activate|disable) lock_cutover "$3" ;;
  *) die 'Unknown phpVMS release action.' ;;
esac

artisan() {
  (
    trap - ERR
    cd "$target" && php artisan "$@" --no-interaction
  )
}

clear_caches() {
  artisan config:clear && artisan route:clear && artisan view:clear
}

preflight() { php "$release_dir/bin/phpvms-preflight.php" "$target" "$1"; }

verify_files() {
  local path mode accepted filehash
  while IFS=$'\t' read -r path mode accepted; do
    check_path "$path"
    if [[ $mode == preserve && -f $target/$path ]]; then
      continue
    fi
    filehash=-
    if [[ -e $target/$path ]]; then
      [[ -f $target/$path ]] || die "Expected a regular file at $path"
      filehash=$(sha256sum -- "$target/$path" | cut -d ' ' -f 1)
    fi
    if [[ $1 == installed ]]; then
      accepted=$(sha256sum -- "$release_dir/site/$path" | cut -d ' ' -f 1)
    fi
    [[ ,$accepted, == *",$filehash,"* ]] || die "Unrecognized installed source at $path. Review and merge that file before proceeding."
  done < "$release_dir/site-files.tsv"
}

case "$operation" in
  precheck)
    verify_package
    verify_files baseline
    preflight before
    printf '%s\n' 'Installed phpVMS baseline and configuration verified.'
    ;;
  disable)
    rm -f -- "$target/$marker"
    printf '%s\n' 'Production Discord PIREP decisions disarmed.'
    ;;
  activate)
    rm -f -- "$target/$marker"
    verify_package
    verify_files installed
    [[ ${VUSCG_WRITERS_VERIFIED:-} == 1 ]] ||
      die 'Confirm the installed PIREP writers and finance/award listeners share the accounting transaction before arming.'
    artisan config:clear
    release=$(preflight activate)
    [[ $release == "$(cat "$release_dir/RELEASE")" ]] || die 'Loaded gate and package release do not match.'
    temporary=$(mktemp "$target/storage/app/.vuscg-activation.XXXXXXXX")
    printf '%s\n' "$release" > "$temporary"
    chmod 644 "$temporary"
    mv -fT -- "$temporary" "$target/$marker"
    printf '%s\n' 'Production Discord PIREP decisions armed.'
    ;;
  rollback)
    rm -f -- "$target/$marker"
    [[ -f $target/storage/framework/down ]] || die 'Decisions are disarmed. Put the website into Laravel maintenance mode before restoring files.'
    restore_files && clear_caches
    printf '%s\n' 'Website files restored and decisions disarmed. Additive database changes retained.'
    ;;
  apply)
    verify_package
    [[ -f $target/storage/framework/down ]] || die 'Put the website into Laravel maintenance mode before installation.'
    [[ ! -e $target/$marker ]] || die 'Disarm production decisions before replacing files.'
    verify_files baseline
    preflight before
    start_backup "$3" phpvms
    while IFS=$'\t' read -r path mode accepted; do
      [[ $mode == preserve && -f $target/$path ]] && continue
      php -l "$release_dir/site/$path" >/dev/null
      backup_file "$path"
    done < "$release_dir/site-files.tsv"
    on_error() {
      trap - ERR INT TERM
      printf '%s\n' 'Installation failed. Restoring backed-up PHP and Blade files.' >&2
      restore_files && clear_caches || printf '%s\n' "Run website.sh rollback using $backup before reopening." >&2
      exit 1
    }
    trap on_error ERR INT TERM
    while IFS=$'\t' read -r status path; do
      replace_file "$release_dir/site/$path" "$path"
    done < "$backup/touched.tsv"
    clear_caches
    preflight installed
    artisan view:cache
    trap - ERR INT TERM
    printf '%s\n' 'Website installed in maintenance mode. Production decisions remain disarmed.'
    ;;
esac
