#!/usr/bin/env bash
# Nightly backup of the database and the drawings folder, kept 14 days.
# Cron (as root):  15 2 * * * /srv/breeze/deploy/staging/backup.sh >> /var/log/breeze-backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")"
# Under a cPanel account (move-to-cpanel.sh), Podman runs as that user: talk to that user's own Podman service.
[ "$(id -u)" = 0 ] || export DOCKER_HOST=${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock}
umask 077
# The staging copy (add-staging.sh) has its own project name: its files are in breeze-staging_storage and its
# backups go to /var/backups/breeze-staging, so they never overwrite live's.
PROJECT=$(grep -E '^COMPOSE_PROJECT_NAME=' .env 2>/dev/null | cut -d= -f2- || true)
# Under a cPanel account the backups stay in that account: ~/backups/<project>.
if [ "$(id -u)" = 0 ]; then BASE=/var/backups; else BASE=$HOME/backups; fi
DIR=${BACKUP_DIR:-$BASE/${PROJECT:-breeze}}
mkdir -p "$DIR"
STAMP=$(date +%F)
docker compose exec -T db pg_dump -U postgres --format=custom breeze > "$DIR/db-$STAMP.dump"
docker run --rm -v ${PROJECT:-breeze}_storage:/storage:ro -v "$DIR":/out docker.io/library/busybox:1.37 tar czf "/out/files-$STAMP.tgz" -C /storage .
find "$DIR" -name 'db-*.dump' -mtime +14 -delete
find "$DIR" -name 'files-*.tgz' -mtime +14 -delete
echo "backup $STAMP done"
