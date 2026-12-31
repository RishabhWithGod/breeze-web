#!/usr/bin/env bash
# Nightly database backup (cron: 15 2 * * * /srv/breeze/server/deploy/backup.sh). Copy the folder off the server
# (rclone, rsync or `aws s3 cp`), since a backup on the same disk doesn't survive losing the VPS.
set -euo pipefail
DIR=${BACKUP_DIR:-/var/backups/breeze}
mkdir -p "$DIR"
pg_dump --format=custom --no-owner "${BACKUP_DATABASE_URL:?set BACKUP_DATABASE_URL}" > "$DIR/breeze-$(date +%F).dump"
find "$DIR" -name 'breeze-*.dump' -mtime +14 -delete
