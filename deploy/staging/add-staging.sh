#!/usr/bin/env bash
# Adds a separate staging site next to the live one on the same cPanel server, without touching live.
# Run it from a second copy of the code (never from the live folder /srv/breeze):
#   git clone -b main "$(git -C /srv/breeze remote get-url origin)" /srv/breeze-staging
#   /srv/breeze-staging/deploy/staging/add-staging.sh staging.breezeestimating.ai
# Staging gets its own settings, database, files, images and port (127.0.0.1:8089), under the compose project
# "breeze-staging". Safe to run again.
#   add-staging.sh --github-key   makes the key for GitHub's "Deploy staging" (prints it once, for the STAGING_SSH_KEY secret)
set -euo pipefail
cd "$(dirname "$0")"
HERE=$(pwd -P)
LIVE_DIR=${LIVE_DIR:-/srv/breeze/deploy/staging}
say() { printf '\n== %s\n' "$*"; }
die() { printf '\nSTOPPED: %s\n' "$*" >&2; exit 1; }

if [ -d "$LIVE_DIR" ] && [ "$HERE" = "$(cd "$LIVE_DIR" && pwd -P)" ]; then
  die "this is the live folder. Run it from /srv/breeze-staging/deploy/staging instead."
fi

if [ "${1:-}" = "--github-key" ]; then
  # A key that can only run this copy's update.sh. Re-running replaces the old one.
  KEY=/root/.ssh/github_actions_staging
  AUTH=/root/.ssh/authorized_keys
  touch "$AUTH" && chmod 600 "$AUTH"
  sed -i '/ github-actions-staging$/d' "$AUTH"
  rm -f "$KEY" "$KEY.pub"
  ssh-keygen -q -t ed25519 -N "" -C "github-actions-staging" -f "$KEY"
  echo "command=\"$HERE/update.sh\",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding $(cat "$KEY.pub")" >> "$AUTH"
  echo
  echo "Copy everything on the next line, from BREEZEKEY: through :END, into GitHub's STAGING_SSH_KEY secret:"
  echo
  echo "BREEZEKEY:$(base64 -w0 "$KEY"):END"
  rm -f "$KEY"
  echo
  echo "(The server no longer keeps this copy. If it gets lost, just run this again for a new one.)"
  exit 0
fi

DOMAIN=${1:-staging.breezeestimating.ai}
ROOT_DOMAIN=${DOMAIN#*.}
SUB=${DOMAIN%%.*}
PORT=8089
TLS_PORT=8444
command -v whmapi1 >/dev/null && [ -x /scripts/whoowns ] || die "this doesn't look like a cPanel server (no /scripts/whoowns)."

say "1/5 Settings for $DOMAIN"
if [ ! -f .env ]; then
  if ss -ltnH "sport = :$PORT" | grep -q .; then die "port $PORT is already in use on this server."; fi
  ./make-env.sh "$DOMAIN" >/dev/null
  sed -i "s/^WEB_HTTP_BIND=.*/WEB_HTTP_BIND=127.0.0.1:$PORT/; s/^WEB_HTTPS_BIND=.*/WEB_HTTPS_BIND=127.0.0.1:$TLS_PORT/; s/^ROLE_PREVIEW=.*/ROLE_PREVIEW=on/" .env
  cat >> .env <<ENV

# This is the staging copy: its own compose project (containers, database, files) and image names, so it never
# touches live. Don't change these two.
COMPOSE_PROJECT_NAME=breeze-staging
IMAGE_PREFIX=breeze-staging
ENV
  # Same AI key as live, so takeoffs work the same way. Emails stay off here (they go to the log).
  LIVE_KEY=$(grep -E '^ANTHROPIC_API_KEY=' "$LIVE_DIR/.env" 2>/dev/null | head -1 | cut -d= -f2- || true)
  if [ -n "$LIVE_KEY" ]; then
    sed -i "s|^ANTHROPIC_API_KEY=.*|ANTHROPIC_API_KEY=$LIVE_KEY|" .env
    echo "AI key: copied from live."
  else
    echo "AI key: none found on live, so staging runs without it for now."
  fi
  echo "Created .env (port $PORT, role preview on)."
else
  grep -q '^COMPOSE_PROJECT_NAME=breeze-staging$' .env || die ".env here isn't a staging .env (no COMPOSE_PROJECT_NAME=breeze-staging)."
  echo ".env already exists, keeping it."
fi

say "2/5 Building and starting staging (the first time takes 10 to 20 minutes)"
./update.sh main

say "3/5 Sample sign-in"
docker compose run --rm seed-demo
docker compose run --rm seed-demo node dist/scripts/seedCrew.js >/dev/null 2>&1 || true

say "4/5 Web address $DOMAIN in cPanel"
# Live is its own cPanel account (app.breezeestimating.ai), so staging gets its own account too. Its cPanel login
# password is random and never needed: everything is managed from WHM as root.
OWNER=$(/scripts/whoowns "$DOMAIN" 2>/dev/null || true)
if [ -z "$OWNER" ]; then
  OWNER=${STAGING_CPANEL_USER:-breezestg}
  whmapi1 createacct username="$OWNER" domain="$DOMAIN" password="$(openssl rand -base64 24 | tr -d '/+=')Aa1!" plan=default \
    | grep -q 'result: 1' || die "WHM could not create a cPanel account for $DOMAIN. Create it in WHM → Create a New Account, then run this again."
  echo "Created cPanel account $OWNER for $DOMAIN."
else
  echo "$DOMAIN is already in cPanel (account $OWNER)."
fi
./cpanel-proxy.sh "$DOMAIN"
/usr/local/cpanel/bin/autossl_check --user="$OWNER" >/dev/null 2>&1 &
echo "Asked cPanel for the HTTPS certificate (AutoSSL). It usually arrives within a few minutes once DNS is right."

say "5/5 Checks"
curl -s "http://127.0.0.1:$PORT/api/health" | grep -q '"ok":true' && echo "Staging app: healthy" || echo "Staging app: NOT healthy yet. See: docker compose logs --tail 100 api"
(cd "$LIVE_DIR" 2>/dev/null && docker compose ps --format '{{.Service}} {{.State}}' 2>/dev/null | sed 's/^/Live still running: /') || true
SERVER_IP=$(curl -s4 --max-time 10 https://api.ipify.org || hostname -i | awk '{print $1}')
NOW=$(dig +short A "$DOMAIN" @8.8.8.8 2>/dev/null | tail -1)
NS=$(dig +short NS "$ROOT_DOMAIN" @8.8.8.8 2>/dev/null | tr '\n' ' ')
echo
if [ "$NOW" = "$SERVER_IP" ]; then
  echo "DNS: $DOMAIN already points here ($SERVER_IP). Nothing to do."
else
  echo "DNS: ONE STEP LEFT. $DOMAIN does not point to this server yet (now: ${NOW:-nothing})."
  echo "  Where: the DNS for $ROOT_DOMAIN is at: $NS"
  echo "  Add an A record:  Name: $SUB   Value: $SERVER_IP"
fi
echo
echo "Sample sign-in for https://$DOMAIN :"
grep -E '^DEMO_(EMAIL|PASSWORD)=' .env
echo
echo "All done on the server."
