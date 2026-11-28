# Shared by the cutover tools. Requires GNU coreutils and flock.
set -Eeuo pipefail
umask 077
release_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)

die() { printf '%s\n' "$*" >&2; exit 1; }

verify_package() {
  (cd "$release_dir" && sha256sum --quiet -c SHA256SUMS) || die 'Release checksum verification failed.'
}

outside_target() {
  case "$1/" in "$target/"*) die 'Backups and release files must be outside the application directory.' ;; esac
}

lock_cutover() {
  local state
  state=$(realpath -m "$1")
  outside_target "$state"
  if [[ ! -d $state ]]; then mkdir -p -- "$state"; fi
  [[ -O $state && $(stat -c %a "$state") == 700 ]] ||
    die 'Use a dedicated backup directory owned by this account with mode 0700.'
  command -v flock >/dev/null || die 'The cutover tools require flock from util-linux.'
  exec 9>"$state/.cutover.lock"
  flock -n 9 || die 'A cutover already holds this lock.'
}

start_backup() {
  backup=$(mktemp -d "$(realpath "$1")/$2.XXXXXXXX")
  printf '%s\n' "$target" > "$backup/target"
  : > "$backup/touched.tsv"
  printf 'Backup directory %s\n' "$backup"
}

check_path() {
  local path="$target/$1"
  [[ ! -L $path ]] || die "Refusing symbolic link $path"
  [[ $(realpath -m -- "$path") == "$path" ]] || die "Refusing nonlocal or linked path $path"
}

backup_file() {
  local path=$1
  check_path "$path"
  if [[ -e $target/$path ]]; then
    [[ -f $target/$path ]] || die "Expected a regular file at $path"
    mkdir -p -- "$backup/files/$(dirname "$path")"
    cp -p -- "$target/$path" "$backup/files/$path"
    printf 'existing\t%s\n' "$path" >> "$backup/touched.tsv"
  else
    printf 'absent\t%s\n' "$path" >> "$backup/touched.tsv"
  fi
}

replace_file() {
  local source=$1 path=$2 temporary
  check_path "$path"
  (umask 022; mkdir -p -- "$target/$(dirname "$path")") || return 1
  temporary=$(mktemp "$target/$(dirname "$path")/.vuscg.XXXXXXXX")
  if ! cp -p -- "$source" "$temporary"; then rm -f -- "$temporary"; return 1; fi
  if [[ -e $target/$path ]]; then
    if ! chmod --reference="$target/$path" "$temporary" ||
      { [[ $EUID == 0 ]] && ! chown --reference="$target/$path" "$temporary"; }; then
      rm -f -- "$temporary"
      return 1
    fi
  fi
  mv -fT -- "$temporary" "$target/$path"
}

restore_files() {
  local status path
  while IFS=$'\t' read -r status path; do
    check_path "$path"
    case "$status" in
      existing) replace_file "$backup/files/$path" "$path" || return 1 ;;
      absent) rm -f -- "$target/$path" || return 1 ;;
      *) return 1 ;;
    esac
  done < "$backup/touched.tsv"
}

read_backup() {
  backup=$(realpath "$1")
  [[ -f $backup/target && -f $backup/touched.tsv && $(cat "$backup/target") == "$target" ]] ||
    die 'The backup does not match this application directory.'
}
