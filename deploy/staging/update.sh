#!/usr/bin/env bash
# Installs the latest code and rebuilds whatever changed. Database and uploaded files are kept.
#   /srv/breeze/deploy/staging/update.sh            update the branch the server is on
#   /srv/breeze/deploy/staging/update.sh main       switch to (or update) the branch "main"
# GitHub Actions calls this over SSH with "deploy <branch>" (see .github/workflows/deploy-live.yml),
# or "bench list | show <job> | rerun <fingerprint> | file <fingerprint>" to score the AI on uploaded drawings (.github/workflows/ai-bench.yml),
# or "status" for a read-only go-live check (.github/workflows/server-status.yml).
set -euo pipefail
cd "$(dirname "$0")"
# Under a cPanel account (move-to-cpanel.sh), Podman runs as that user: talk to that user's own Podman service.
[ "$(id -u)" = 0 ] || export DOCKER_HOST=${DOCKER_HOST:-unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock}

BRANCH=${1:-}
if [ -n "${SSH_ORIGINAL_COMMAND:-}" ]; then
  # The deploy key may only run this script, so read the branch from the command it was sent.
  case "$SSH_ORIGINAL_COMMAND" in
    "deploy "*) BRANCH=${SSH_ORIGINAL_COMMAND#deploy } ;;
    "bench "*)
      # Score the prebuilt AI on drawings already uploaded here (services/ai/breeze_ai/bench.py). Read-only.
      read -r -a ARGS <<< "${SSH_ORIGINAL_COMMAND#bench }"
      case "${ARGS[0]:-}" in
        list) [ ${#ARGS[@]} -eq 1 ] || { echo "usage: bench list" >&2; exit 2; } ;;
        show) [[ ${#ARGS[@]} -eq 2 && "${ARGS[1]}" =~ ^[0-9a-f-]{36}$ ]] || { echo "usage: bench show <job id>" >&2; exit 2; } ;;
        rerun) [[ ${#ARGS[@]} -eq 2 && "${ARGS[1]}" =~ ^[0-9a-f]{8,64}$ ]] || { echo "usage: bench rerun <fingerprint>" >&2; exit 2; } ;;
        file)
          # A test drawing kept on the private bench-drawings branch, named <fingerprint>.pdf; it is
          # streamed to the worker and never written to the uploads or the database.
          [[ ${#ARGS[@]} -eq 2 && "${ARGS[1]}" =~ ^[0-9a-f]{12}$ ]] || { echo "usage: bench file <fingerprint>" >&2; exit 2; }
          git -C ../.. fetch --quiet origin bench-drawings
          git -C ../.. show "FETCH_HEAD:${ARGS[1]}.pdf" | docker compose exec -T ai-worker python -m breeze_ai.bench file "${ARGS[1]}"
          exit "${PIPESTATUS[1]}" ;;
        *) echo "usage: bench list | show <job id> | rerun <fingerprint> | file <fingerprint>" >&2; exit 2 ;;
      esac
      exec docker compose exec -T ai-worker python -m breeze_ai.bench "${ARGS[@]}" ;;
    status) exec ./status.sh ;;
    *) echo "only 'deploy <branch>', 'bench ...' or 'status' is allowed" >&2; exit 2 ;;
  esac
fi
if [ -n "$BRANCH" ] && { ! [[ "$BRANCH" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]] || [[ "$BRANCH" == *..* ]]; }; then echo "bad branch name" >&2; exit 2; fi

if [ -n "$BRANCH" ]; then
  git -C ../.. fetch --quiet origin "$BRANCH"
  # The server never has its own code changes (.env is not tracked), so match GitHub exactly.
  git -C ../.. checkout --quiet -f -B "$BRANCH" "origin/$BRANCH"
else
  git -C ../.. pull --ff-only
fi
echo "Deploying $(git -C ../.. rev-parse --abbrev-ref HEAD) @ $(git -C ../.. log -1 --format='%h %s')"

docker compose up -d --build --remove-orphans
docker image prune -f >/dev/null
docker compose ps
# Fail the deploy if the API doesn't come up healthy within 2 minutes.
for _ in $(seq 1 24); do
  if docker compose exec -T api node -e "fetch('http://127.0.0.1:4000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
    echo "Staging is up."
    # Field App sign-ins for the sample crew. Does nothing without the demo workspace.
    docker compose run --rm seed-demo node dist/scripts/seedCrew.js || echo "Could not add the Field App crew sign-ins." >&2
    exit 0
  fi
  sleep 5
done
echo "The API did not report healthy. Check: docker compose logs --tail 100 api" >&2
exit 1
