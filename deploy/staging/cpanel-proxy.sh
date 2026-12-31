#!/usr/bin/env bash
# Points one cPanel domain at Breeze (the WEB_HTTP_BIND address in .env, 127.0.0.1:8088 by default) through Apache, using cPanel's supported "userdata include"
# files, so the change survives cPanel updates and touches no other site.
#   ./cpanel-proxy.sh app.breezeestimating.ai            add the proxy (the cPanel user is found automatically)
#   ./cpanel-proxy.sh app.breezeestimating.ai --remove   take it out again
set -euo pipefail
cd "$(dirname "$0")"
# Live listens on 127.0.0.1:8088; the staging copy (add-staging.sh) on 127.0.0.1:8089.
BIND=$(grep -E '^WEB_HTTP_BIND=' .env 2>/dev/null | head -1 | cut -d= -f2- || true)
BIND=${BIND:-127.0.0.1:8088}
DOMAIN=${1:?usage: ./cpanel-proxy.sh <domain> [--remove]}
USER_=$(/scripts/whoowns "$DOMAIN" 2>/dev/null || true)
[ -n "$USER_" ] || { echo "cPanel doesn't know $DOMAIN. Create it under cPanel → Domains first." >&2; exit 1; }
STD=/etc/apache2/conf.d/userdata/std/2_4/$USER_/$DOMAIN
SSL=/etc/apache2/conf.d/userdata/ssl/2_4/$USER_/$DOMAIN

if [ "${2:-}" = "--remove" ]; then
  rm -f "$STD/breeze-proxy.conf" "$SSL/breeze-proxy.conf"
else
  for m in proxy_module proxy_http_module headers_module; do
    httpd -M 2>/dev/null | grep -q "$m" || { echo "Apache module $m is missing (EasyApache 4 → enable mod_${m%_module})." >&2; exit 1; }
  done
  mkdir -p "$STD" "$SSL"
  # Plain http only redirects to https (except /.well-known/, which AutoSSL needs). The proxy lives on https.
  cat > "$STD/breeze-proxy.conf" <<CONF
# Breeze: send http to https (made by deploy/staging/cpanel-proxy.sh)
RedirectMatch 301 "^/(?!\.well-known/)(.*)$" "https://$DOMAIN/\$1"
CONF
  cat > "$SSL/breeze-proxy.conf" <<CONF
# Breeze: forward everything to the app on $BIND (made by deploy/staging/cpanel-proxy.sh)
ProxyPreserveHost On
ProxyPass /.well-known/ !
ProxyPass / http://$BIND/ timeout=300
ProxyPassReverse / http://$BIND/
RequestHeader set X-Forwarded-Proto "https"
LimitRequestBody 272629760
# Some hosts' Apache adds "cache for days" to every answer; the app sets its own caching (sign-in answers must never be kept).
<IfModule mod_expires.c>
ExpiresActive Off
</IfModule>
Header unset Expires
CONF
fi

# rebuildhttpdconf checks the configuration; Apache is only restarted if it passes.
/scripts/rebuildhttpdconf
apachectl configtest
/scripts/restartsrv_httpd
echo "Done for $DOMAIN (cPanel user $USER_)."
