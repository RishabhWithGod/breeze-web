#!/usr/bin/env bash
# Moves a Breeze copy that runs as root (/srv/breeze or /srv/breeze-staging) into a cPanel account, where it runs
# under that account's own (rootless) Podman. After the move nothing needs root day to day, and the account can be
# given to someone without giving them the server. Run as root, from WHM → Terminal:
#
#   move-to-cpanel.sh prepare  <cpanel-user> <old deploy/staging dir> [--fresh]
#       Sets the account up (shell, container ids, its own Podman that starts at boot), downloads the code from
#       SOURCE_REPO (default amasseypm/breeze) and builds the images. The old copy keeps running: no downtime.
#       Without --fresh the old copy's settings (.env, country gate) are copied. With --fresh the account gets new
#       passwords and secrets, no AI key and no email, and later starts with sample data only (for staging).
#   move-to-cpanel.sh cutover  <cpanel-user> <old deploy/staging dir>
#       Stops the old copy, copies its database and files into the account (unless --fresh), starts it there on the
#       same port (so Apache needs no change), checks every table's row count and the file count match, moves the
#       nightly backup to the account, and makes the account's GitHub deploy key. The old copy's data is kept.
#   move-to-cpanel.sh rollback <cpanel-user> <old deploy/staging dir>
#       Stops the account's copy and starts the old one again (anything saved after the cutover is not in it).
set -euo pipefail
ACTION=${1:-}; U=${2:-}; FROM=${3:-}; FRESH=0
[ "${4:-}" = "--fresh" ] && FRESH=1
SOURCE_REPO=${SOURCE_REPO:-amasseypm/breeze}
say() { printf '\n== %s\n' "$*"; }
die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run this as root (WHM → Terminal)."
case "$ACTION" in prepare|cutover|rollback) ;; *) sed -n '2,20p' "$0"; exit 2 ;; esac
[ -n "$U" ] && id "$U" >/dev/null 2>&1 || die "there is no account '$U'. Create it in WHM first."
[ -n "$FROM" ] && [ -f "$FROM/docker-compose.yml" ] || die "'$FROM' is not a Breeze deploy/staging folder."
FROM=$(cd "$FROM" && pwd -P)
H=$(getent passwd "$U" | cut -d: -f6)
UID_=$(id -u "$U")
APP=$H/breeze/deploy/staging
RUN=/run/user/$UID_
# Runs a command as the account, with its own Podman service.
asu() {
  runuser -u "$U" -- env -i HOME="$H" USER="$U" LOGNAME="$U" PATH=/usr/local/bin:/usr/bin:/bin \
    XDG_RUNTIME_DIR="$RUN" DBUS_SESSION_BUS_ADDRESS="unix:path=$RUN/bus" DOCKER_HOST="unix://$RUN/podman/podman.sock" \
    bash -c "cd ~ && $1"
}
envval() { grep -E "^$1=" "$2" 2>/dev/null | head -1 | cut -d= -f2- || true; }
project() { local p; p=$(envval COMPOSE_PROJECT_NAME "$1/.env"); echo "${p:-breeze}"; }
# Row count of every table, as one line, so the old and new copies can be compared exactly.
COUNTS_SQL="select string_agg(t||'='||(xpath('/row/c/text()', query_to_xml('select count(*) c from public.'||quote_ident(t), false, true, '')))[1]::text, ' ' order by t) from (select tablename t from pg_tables where schemaname='public') s"

if [ "$ACTION" = prepare ]; then
  say "1/5 Account $U: shell, container ids, its own Podman"
  [ "$(getent passwd "$U" | cut -d: -f7)" = /bin/bash ] || usermod -s /bin/bash "$U"
  if ! grep -q "^$U:" /etc/subuid; then
    START=$(awk -F: '{e=$2+$3; if (e>m) m=e} END {print (m<100000 ? 100000 : m)}' /etc/subuid /etc/subgid 2>/dev/null || echo 100000)
    usermod --add-subuids "$START-$((START+65535))" --add-subgids "$START-$((START+65535))" "$U"
  fi
  loginctl enable-linger "$U"
  systemctl start "user@$UID_.service"
  for _ in $(seq 1 20); do [ -S "$RUN/bus" ] && break; sleep 1; done
  asu "podman system migrate >/dev/null 2>&1 || true; systemctl --user enable --now podman.socket podman-restart.service"
  asu "grep -q DOCKER_HOST ~/.bashrc 2>/dev/null || printf '\n# Breeze: docker compose talks to this account'\''s own Podman\nexport DOCKER_HOST=unix://\$XDG_RUNTIME_DIR/podman/podman.sock\n' >> ~/.bashrc"
  echo "Done: $U runs its own Podman, started at boot."

  say "2/5 Read-only GitHub key for $SOURCE_REPO"
  asu "install -m 700 -d ~/.ssh && { [ -f ~/.ssh/breeze_source ] || ssh-keygen -q -t ed25519 -N '' -C '$U@breeze' -f ~/.ssh/breeze_source; } \
    && ssh-keyscan -t ed25519 github.com > ~/.ssh/known_hosts 2>/dev/null \
    && printf 'Host github.com\n  IdentityFile ~/.ssh/breeze_source\n  IdentitiesOnly yes\n' > ~/.ssh/config && chmod 600 ~/.ssh/config"
  if ! asu "git ls-remote git@github.com:$SOURCE_REPO.git >/dev/null 2>&1"; then
    echo
    echo "ONE STEP ON GITHUB, then run this same command again:"
    echo "  Open https://github.com/$SOURCE_REPO/settings/keys/new"
    echo "  Title: $U server (read-only)    Key: the line below    Leave 'Allow write access' unticked."
    echo
    cat "$H/.ssh/breeze_source.pub"
    exit 0
  fi
  echo "GitHub key works."

  say "3/5 Code"
  if [ ! -d "$H/breeze/.git" ]; then asu "git clone --quiet -b main git@github.com:$SOURCE_REPO.git breeze"; fi
  chmod 700 "$H/breeze"
  asu "git -C breeze log -1 --format='%h %s'"

  say "4/5 Settings"
  if [ -f "$APP/.env" ]; then
    echo "$APP/.env already exists, keeping it."
  elif [ "$FRESH" = 1 ]; then
    DOMAIN=$(envval SITE_DOMAIN "$FROM/.env")
    asu "cd $APP && ./make-env.sh '$DOMAIN' >/dev/null"
    # Same address, port and options as the old copy; new passwords and secrets; no AI key and no email.
    for k in WEB_HTTP_BIND WEB_HTTPS_BIND COMPOSE_PROJECT_NAME IMAGE_PREFIX ROLE_PREVIEW ENGINE_PICKER AI_ENGINES SIGNUP; do
      v=$(envval "$k" "$FROM/.env"); [ -n "$v" ] || continue
      if grep -qE "^$k=" "$APP/.env"; then sed -i "s|^$k=.*|$k=$v|" "$APP/.env"; else echo "$k=$v" >> "$APP/.env"; fi
    done
    touch "$APP/.fresh"
    echo "New settings for $DOMAIN (own passwords, no AI key, emails go to the log)."
  else
    install -o "$U" -g "$U" -m 600 "$FROM/.env" "$APP/.env"
    [ -f "$FROM/docker-compose.override.yml" ] && install -o "$U" -g "$U" -m 600 "$FROM/docker-compose.override.yml" "$APP/"
    [ -d "$FROM/geoip" ] && { cp -a "$FROM/geoip" "$APP/"; chown -R "$U:" "$APP/geoip"; }
    echo "Copied the settings, the country gate's files and the compose override from $FROM."
  fi
  chown "$U:" "$APP/.env" && chmod 600 "$APP/.env"

  say "5/5 Building the images (10 to 20 minutes the first time). The old copy keeps running."
  asu "cd $APP && docker compose build --pull 2>&1 | tail -n 5"
  echo
  echo "Prepared. Nothing has changed for visitors yet. Next: $0 cutover $U $FROM"
  exit 0
fi

OLDP=$(project "$FROM")
BIND=$(envval WEB_HTTP_BIND "$APP/.env"); BIND=${BIND:-127.0.0.1:8088}

if [ "$ACTION" = rollback ]; then
  say "Rolling back: stopping $U's copy and starting the old one in $FROM"
  asu "cd $APP && docker compose down" || true
  crontab -u "$U" -l 2>/dev/null | grep -v "$APP/backup.sh" | crontab -u "$U" - || true
  [ -f /root/.ssh/authorized_keys.before-move ] && cp /root/.ssh/authorized_keys.before-move /root/.ssh/authorized_keys
  if [ "$OLDP" = breeze ] && ! crontab -l 2>/dev/null | grep -q "$FROM/backup.sh"; then
    (crontab -l 2>/dev/null; echo "15 2 * * * $FROM/backup.sh >> /var/log/breeze-backup.log 2>&1") | crontab -
  fi
  (cd "$FROM" && docker compose up -d)
  sleep 10
  curl -s "http://$BIND/api/health"; echo
  echo "The old copy is running again."
  exit 0
fi

# cutover
[ -f "$APP/.env" ] || die "run '$0 prepare $U $FROM' first."
asu "cd $APP && docker compose config -q" || die "the account's settings don't load. Run prepare again."
if [ "$FRESH" = 0 ] && [ -f "$APP/.fresh" ]; then FRESH=1; fi
NEWP=$(project "$APP")

if [ "$FRESH" = 1 ]; then
  say "1/4 Stopping the old copy in $FROM (its data is kept)"
  (cd "$FROM" && docker compose down)
  say "2/4 Starting in $U with sample data only"
  asu "cd $APP && docker compose up -d && docker compose run --rm seed-demo && (docker compose run --rm seed-demo node dist/scripts/seedCrew.js >/dev/null 2>&1 || true)"
else
  say "1/6 Counting what's in the old copy"
  OLD_ROWS=$(cd "$FROM" && docker compose exec -T db psql -U postgres -d breeze -tAc "$COUNTS_SQL")
  OLD_FILES=$(docker run --rm -v "${OLDP}_storage:/s:ro" docker.io/library/busybox:1.37 find /s -type f | wc -l)
  echo "Old copy: $OLD_FILES files; $(echo "$OLD_ROWS" | wc -w) tables."

  say "2/6 Stopping the app (the site is down from here) and taking a final backup"
  (cd "$FROM" && docker compose stop web api ai-worker ai-api custom-ai-worker)
  # Nothing can change now, so count again: this is what the new copy must match.
  OLD_ROWS=$(cd "$FROM" && docker compose exec -T db psql -U postgres -d breeze -tAc "$COUNTS_SQL")
  (cd "$FROM" && ./backup.sh)
  STAMP=$(date +%F)
  install -o "$U" -g "$U" -m 700 -d "$H/move"
  install -o "$U" -g "$U" -m 600 "/var/backups/$OLDP/db-$STAMP.dump" "/var/backups/$OLDP/files-$STAMP.tgz" "$H/move/"
  (cd "$FROM" && docker compose down)

  say "3/6 Restoring into $U and starting it on $BIND"
  asu "cd $APP && ./restore.sh ~/move/db-$STAMP.dump ~/move/files-$STAMP.tgz"
fi

say "Waiting for the app to answer"
OK=0
for _ in $(seq 1 36); do
  if curl -fs "http://$BIND/api/health" | grep -q '"ok":true'; then OK=1; break; fi
  sleep 5
done
[ "$OK" = 1 ] && echo "Healthy on $BIND." || echo "NOT healthy yet. Look at: runuser -u $U -- bash -lc 'cd $APP && docker compose logs --tail 100 api'"

if [ "$FRESH" = 0 ]; then
  say "4/6 Checking nothing is missing"
  NEW_ROWS=$(asu "cd $APP && docker compose exec -T db psql -U postgres -d breeze -tAc \"$COUNTS_SQL\"")
  NEW_FILES=$(asu "docker run --rm -v ${NEWP}_storage:/s:ro docker.io/library/busybox:1.37 find /s -type f | wc -l")
  if [ "$OLD_ROWS" = "$NEW_ROWS" ] && [ "$OLD_FILES" = "$NEW_FILES" ]; then
    echo "MATCH: every table has the same number of rows, and all $NEW_FILES files are there."
  else
    echo "MISMATCH. Files: old $OLD_FILES, new $NEW_FILES."
    diff <(echo "$OLD_ROWS" | tr ' ' '\n') <(echo "$NEW_ROWS" | tr ' ' '\n') || true
    echo "To go back to the old copy right away: $0 rollback $U $FROM"
    exit 1
  fi

  say "5/6 Nightly backup now runs in $U (kept 14 days in $H/backups)"
  crontab -l 2>/dev/null | grep -v "$FROM/backup.sh" | crontab - || true
  (crontab -u "$U" -l 2>/dev/null | grep -v "$APP/backup.sh"; echo "15 2 * * * $APP/backup.sh >> $H/backups/backup.log 2>&1") | crontab -u "$U" -
  install -o "$U" -g "$U" -m 700 -d "$H/backups"
fi

say "GitHub deploys now log in as $U, not root"
AUTH=/root/.ssh/authorized_keys
if [ -f "$AUTH" ]; then
  [ -f "$AUTH.before-move" ] || cp -p "$AUTH" "$AUTH.before-move"
  sed -i "\#command=\"$FROM/update.sh\"#d" "$AUTH"
fi
TAG=github-actions-$U
asu "install -m 700 -d ~/.ssh && rm -f ~/.ssh/github_deploy ~/.ssh/github_deploy.pub && ssh-keygen -q -t ed25519 -N '' -C '$TAG' -f ~/.ssh/github_deploy"
KA=$H/.ssh/authorized_keys
touch "$KA" && sed -i "/ $TAG\$/d" "$KA"
echo "command=\"$APP/update.sh\",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding $(cat "$H/.ssh/github_deploy.pub")" >> "$KA"
chown "$U:" "$KA" && chmod 600 "$KA"
DEPLOY_B64=$(base64 -w0 "$H/.ssh/github_deploy")
rm -f "$H/.ssh/github_deploy"
echo
echo "Old copy: stopped, its data kept in the root volumes ${OLDP}_db and ${OLDP}_storage. To go back: $0 rollback $U $FROM"
echo
if [ "$(envval COMPOSE_PROJECT_NAME "$APP/.env")" = breeze-staging ]; then SECRET="repository secret STAGING_SSH_KEY"; else SECRET="secret LIVE_SSH_KEY in the environment named live"; fi
echo "Deploy key for GitHub: in $SOURCE_REPO → Settings, save it as the $SECRET. It can only run $APP/update.sh."
echo "Copy it straight into GitHub and don't send it to anyone:"
echo
echo "BREEZEKEY:$DEPLOY_B64:END"
echo
echo "Done."
