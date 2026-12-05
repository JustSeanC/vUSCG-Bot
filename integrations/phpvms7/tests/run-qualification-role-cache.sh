#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/../../.." && pwd)
vendor=$(realpath "${1:?Provide a disposable vendor tree with Illuminate Database and Config 10.48}")
image=${2:-vuscg-php-mysql:local}
version=${3:-5.7.44}
case "$version" in 5.7.44|8.4) ;; *) exit 1 ;; esac

network=$(docker network create --internal "vuscg-role-cache-fixture-$$")
server=
cleanup() {
    if [[ -n $server ]]; then docker stop "$server" >/dev/null; fi
    docker network rm "$network" >/dev/null
}
trap cleanup EXIT
server=$(docker run --network "$network" --network-alias role-cache-mysql --rm -d \
    -e MYSQL_ALLOW_EMPTY_PASSWORD=yes -e MYSQL_DATABASE=vuscg_role_cache_fixture \
    -e MYSQL_USER=fixture -e MYSQL_PASSWORD=local_fixture_only "mysql:$version" --sql-mode=)
for attempt in {1..60}; do
    if docker exec "$server" mysqladmin --protocol TCP -h 127.0.0.1 ping --silent >/dev/null 2>&1; then
        break
    fi
    if [[ $attempt == 60 ]]; then
        echo 'Disposable MySQL did not become ready' >&2
        exit 1
    fi
    sleep 1
done
docker run --rm --network "$network" -v "$repo:/repo:ro" -v "$vendor:/vendor:ro" \
    -e ROLE_CACHE_FIXTURE_AUTOLOAD=/vendor/autoload.php "$image" \
    php /repo/integrations/phpvms7/tests/QualificationRoleCacheFixture.php
