#!/usr/bin/env bash
# Creates deploy/staging/.env with fresh random passwords. Run once:
#   ./make-env.sh staging.example.com               behind a control panel (InterWorx, cPanel, Plesk)
#   ./make-env.sh staging.example.com --standalone  on a plain server: Caddy listens on 80/443 and does HTTPS
#   ./make-env.sh staging.example.com --tunnel      through a Cloudflare Tunnel (no open ports, server IP stays hidden)
#   ./make-env.sh test.invalid --test-link          your own testing through a temporary trycloudflare.com link
#   add --live to any of these for a live server (both takeoff AIs, prebuilt and custom, are on)
# It never touches an existing .env, so it can't wipe the passwords the database was created with.
set -euo pipefail
cd "$(dirname "$0")"
DOMAIN=${1:?usage: ./make-env.sh your-staging-domain [--standalone]}
MODE=""; LIVE=0
for a in "${@:2}"; do case "$a" in --live) LIVE=1 ;; *) MODE=$a ;; esac; done
# Live and staging both offer the prebuilt and custom AIs.
ENGINES=prebuilt,custom; COPIES=1
if [ "$MODE" = "--standalone" ]; then ADDR=$DOMAIN; HTTP=80; HTTPS=443; else ADDR=:80; HTTP=127.0.0.1:8088; HTTPS=127.0.0.1:8443; fi
PROFILES=""; [ "$MODE" = "--tunnel" ] && PROFILES=tunnel
APIURL_LINE=""; [ "$MODE" = "--test-link" ] && { PROFILES=quicklink; APIURL_LINE="API_URL="; }
if [ -e .env ]; then echo ".env already exists, leaving it alone."; exit 1; fi
rnd() { openssl rand -hex 32; }
umask 077
cat > .env <<ENV
# Breeze staging settings. Keep this file private: it holds every password for this server.
SITE_DOMAIN=$DOMAIN

# Behind a control panel: SITE_ADDRESS=:80, WEB_HTTP_BIND=127.0.0.1:8088, WEB_HTTPS_BIND=127.0.0.1:8443 (the panel forwards).
# On a server with no panel: SITE_ADDRESS=<the domain>, WEB_HTTP_BIND=80, WEB_HTTPS_BIND=443 (Caddy does HTTPS).
SITE_ADDRESS=$ADDR
WEB_HTTP_BIND=$HTTP
WEB_HTTPS_BIND=$HTTPS

# Cloudflare Tunnel: COMPOSE_PROFILES=tunnel, and paste the tunnel token after the = sign (Cloudflare → Zero Trust →
# Networks → Tunnels → your tunnel → the long value after "--token" in the install command).
COMPOSE_PROFILES=$PROFILES
$APIURL_LINE
CLOUDFLARE_TUNNEL_TOKEN=

POSTGRES_PASSWORD=$(rnd)
DB_OWNER_PASSWORD=$(rnd)
DB_APP_PASSWORD=$(rnd)
DB_AI_PASSWORD=$(rnd)
APP_SECRET=$(rnd)
AI_INTERNAL_SECRET=$(rnd)

# Type your Anthropic API key after the = sign (no spaces, no quotes). Leave empty to run without Claude.
ANTHROPIC_API_KEY=
CLAUDE_MODEL=claude-opus-5-5
CLAUDE_EFFORT=medium

# Email for invites and password resets. Empty: emails are written to the API log instead of sent.
# SMTP_URL=smtp://USER:PASS@smtp.postmarkapp.com:587
MAIL_FROM=Breeze.Ai <no-reply@$DOMAIN>

# Sign-in for the optional sample workspace (docker compose run --rm seed-demo)
DEMO_EMAIL=demo@$DOMAIN
DEMO_PASSWORD=$(openssl rand -base64 12 | tr -d '/+=')

# Which takeoff AIs this server offers. Prebuilt only: AI_ENGINES=prebuilt and CUSTOM_AI_COPIES=0 (rebuild after changing).
AI_ENGINES=$ENGINES
# Owners and admins may preview other roles from the profile menu: staging only (rebuild after changing).
ROLE_PREVIEW=$([ "$LIVE" = 1 ] && echo off || echo on)
# Address suggestions on address fields: a Google Cloud browser key with the Places API (New) on, restricted to
# https://$DOMAIN/*. Empty: plain address fields. Rebuild the web app after changing (docker compose up -d --build web).
GOOGLE_PLACES_KEY=
CUSTOM_AI_COPIES=$COPIES
# How many takeoffs run at the same time. Raise to 2-4 on a server with spare CPU and memory, then docker compose up -d.
AI_COPIES=1

# true = fake AI results instead of the real AI service (only for troubleshooting)
AI_SIMULATOR=false
ENV
echo "Created $(pwd)/.env for https://$DOMAIN"
