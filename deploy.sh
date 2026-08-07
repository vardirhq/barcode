#!/usr/bin/env bash
#
# Deploy the relay. Runs ON THE SERVER, from the checkout in $DEPLOY_PATH.
#
#   ./deploy.sh              deploy the tip of the default branch
#   ./deploy.sh <git-sha>    deploy a specific commit (what CI passes)
#
# Safe to run by hand, by CI over SSH, or by a Claude Code session on the box.
# It is idempotent: running it twice on the same sha is a no-op restart.

set -euo pipefail

TARGET="${1:-}"
BRANCH="${DEPLOY_BRANCH:-main}"
cd "$(dirname "$0")"

if [[ ! -f .env ]]; then
  echo "error: .env is missing. Copy .env.example and fill it in." >&2
  exit 1
fi

echo "==> Fetching"
git fetch --prune origin

PREVIOUS="$(git rev-parse HEAD)"
if [[ -n "$TARGET" ]]; then
  git checkout --detach "$TARGET"
else
  git checkout --detach "origin/$BRANCH"
fi

DEPLOYING="$(git rev-parse HEAD)"
echo "==> ${PREVIOUS:0:8} -> ${DEPLOYING:0:8}"

echo "==> Building and starting"
docker compose up -d --build

echo "==> Waiting for health"
for _ in $(seq 1 30); do
  if docker compose exec -T relay node -e \
    "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
    2>/dev/null; then
    echo "==> Healthy on ${DEPLOYING:0:8}"
    docker image prune -f --filter "until=168h" >/dev/null 2>&1 || true
    exit 0
  fi
  sleep 2
done

# Roll back rather than leaving the service down. A failed deploy should cost
# the technician nothing.
echo "==> Unhealthy. Rolling back to ${PREVIOUS:0:8}" >&2
git checkout --detach "$PREVIOUS"
docker compose up -d --build
echo "==> Rolled back. Deploy of ${DEPLOYING:0:8} failed." >&2
exit 1
