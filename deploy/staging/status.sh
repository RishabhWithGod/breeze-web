#!/usr/bin/env bash
# Read-only go-live check: what's running, whether backups and email are set up, and which accounts exist.
# Never prints a password, key or email body. Run on the server, or from GitHub: Actions → Server status.
set -uo pipefail
cd "$(dirname "$0")"
# Under a cPanel account (move-to-cpanel.sh), Podman runs as that user: talk to that user's own Podman service.
[ "$(id -u)" = 0 ] || export DOCKER_HOST=${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock}
has() { grep -qE "^$1=.+" .env 2>/dev/null && echo yes || echo NO; }
val() { grep -E "^$1=" .env 2>/dev/null | head -1 | cut -d= -f2-; }
sql() { docker compose exec -T db psql -U postgres -d breeze -tAc "$1" 2>/dev/null; }

echo "== Code"
git -C ../.. log -1 --format='%h %s (%cr)'
echo
echo "== Containers"
docker compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}' 2>/dev/null || docker compose ps
echo
echo "== API health"
docker compose exec -T api node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>r.text()).then(t=>console.log(t)).catch(e=>console.log('DOWN', e.message))" 2>/dev/null || echo "API container not running"
echo
echo "== Settings (yes/NO only, values hidden)"
echo "site address:        $(val SITE_DOMAIN)"
echo "AI engines:          $(val AI_ENGINES)"
echo "AI copies at once:    $(val AI_COPIES)"
echo "AI key set:          $(has ANTHROPIC_API_KEY)"
echo "AI simulator:        $(val AI_SIMULATOR)"
echo "email (SMTP_URL):    $(has SMTP_URL)"
echo "alert email set:     $(has OPS_ALERT_EMAIL)"
echo "mail from:           $(val MAIL_FROM)"
echo
echo "== Backups"
if crontab -l 2>/dev/null | grep -q backup.sh; then echo "nightly cron:        yes"; else echo "nightly cron:        NO"; fi
PROJECT=$(val COMPOSE_PROJECT_NAME)
if [ "$(id -u)" = 0 ]; then BASE=/var/backups; else BASE=$HOME/backups; fi
DIR=${BACKUP_DIR:-$BASE/${PROJECT:-breeze}}
if ls "$DIR"/db-*.dump >/dev/null 2>&1; then
  echo "latest backups:"; ls -lh --time-style=+%F "$DIR" | tail -n 4 | awk '{print "  "$6"  "$5"  "$7}'
else echo "latest backups:      none in $DIR"; fi
echo
echo "== Accounts"
echo "companies and sign-ins:"
sql "select '  '||c.name||': '||count(u.id)||' sign-in(s)' from companies c left join users u on u.company_id=c.id group by c.name order by c.name" || echo "  (could not read the database)"
echo "sign-ins in total:   $(sql 'select count(*) from users')"
echo "demo sign-in exists: $(sql "select case when count(*)>0 then 'yes' else 'no' end from users where lower(email)=lower('$(val DEMO_EMAIL)')")"
echo
echo "== AI queue"
sql "select '  '||status||': '||count(*) from ai_jobs group by status order by status" || echo "  (no AI jobs table)"
echo
echo "== Disk"
df -h / | tail -1 | awk '{print "used "$3" of "$2" ("$5"), "$4" free"}'
