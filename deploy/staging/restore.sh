#!/usr/bin/env bash
# Moves Breeze onto this server from a backup made by backup.sh on the old one.
#   1. Copy the old server's deploy/staging/.env here first (same passwords and secrets), and edit SITE_DOMAIN if it changed.
#   2. ./restore.sh /path/to/db-YYYY-MM-DD.dump /path/to/files-YYYY-MM-DD.tgz
set -euo pipefail
cd "$(dirname "$0")"
# Under a cPanel account (move-to-cpanel.sh), Podman runs as that user: talk to that user's own Podman service.
[ "$(id -u)" = 0 ] || export DOCKER_HOST=${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock}
DB=${1:?usage: ./restore.sh db-DATE.dump files-DATE.tgz}
FILES=${2:?usage: ./restore.sh db-DATE.dump files-DATE.tgz}
[ -f .env ] || { echo "Copy .env from the old server first."; exit 1; }

docker compose up -d db
until docker compose exec -T db pg_isready -U postgres -d breeze >/dev/null 2>&1; do sleep 2; done
docker compose stop api ai-worker ai-api web 2>/dev/null || true

echo "Restoring database..."
docker compose exec -T db pg_restore -U postgres -d breeze --clean --if-exists < "$DB"

echo "Restoring drawings and photos..."
docker compose run --rm --no-deps storage-init >/dev/null
PROJECT=$(grep -E '^COMPOSE_PROJECT_NAME=' .env | cut -d= -f2- || true)
docker run --rm -v ${PROJECT:-breeze}_storage:/storage -v "$(cd "$(dirname "$FILES")" && pwd)":/in:ro docker.io/library/busybox:1.37 \
  sh -c "tar xzf /in/$(basename "$FILES") -C /storage && chown -R 1000:1000 /storage"

docker compose up -d
docker compose ps
echo "Done. Sign in at https://$(grep ^SITE_DOMAIN= .env | cut -d= -f2) with the same accounts as before."
