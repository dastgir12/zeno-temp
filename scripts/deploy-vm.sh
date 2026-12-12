#!/usr/bin/env bash
# Build the image with Cloud Build (no local Docker needed), tag it with the
# git commit, and point the VM at it. The VM's watcher sees the metadata
# change and rolls the container itself, so no SSH is involved. Then verify
# /health over HTTPS reports the new image. Run from Git Bash with gcloud
# authenticated.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=${PROJECT:-xeno-api-prod}
REGION=${REGION:-us-central1}
ZONE=${ZONE:-us-central1-a}
VM=${VM:-xeno-api}
IMAGE_BASE="$REGION-docker.pkg.dev/$PROJECT/xeno/api"
SHA=$(git rev-parse --short HEAD)
if [ -n "$(git status --porcelain)" ]; then
  echo "working tree is dirty; commit first so the image tag means something" >&2
  exit 1
fi
IMAGE="$IMAGE_BASE:$SHA"

g() { gcloud --project "$PROJECT" --quiet "$@"; }

# Expired gcloud credentials make every later step hang on a reauth prompt
# that a non-interactive shell can never answer. Fail fast instead.
echo "--- auth preflight"
if ! timeout 30 gcloud auth print-access-token >/dev/null 2>&1; then
  echo "gcloud credentials are missing or expired. Run: gcloud auth login" >&2
  exit 1
fi

if [ "${SKIP_BUILD:-}" != "1" ]; then
  echo "--- build $IMAGE"
  g builds submit --tag "$IMAGE" --timeout=20m . 2>&1 | grep -E "^(ID|STATUS|ERROR)|SUCCESS|FAILURE|Step #|error" | tail -8
  g artifacts docker tags add "$IMAGE" "$IMAGE_BASE:latest" >/dev/null 2>&1 || true
fi

echo "--- roll (metadata update; the VM watcher does the rest)"
g compute instances add-metadata "$VM" --zone="$ZONE" --metadata="xeno-image=$IMAGE" >/dev/null
HOST=$(g compute instances describe "$VM" --zone="$ZONE" --format="value(metadata.items.xeno-host)")

echo "--- health https://$HOST"
for i in $(seq 1 60); do
  if body=$(curl -sf --max-time 10 "https://$HOST/health" 2>/dev/null) && echo "$body" | grep -q "\"image\":\"$IMAGE\""; then
    echo "$body" | cut -c1-320
    echo
    echo "deployed $IMAGE at https://$HOST"
    exit 0
  fi
  sleep 5
done
echo "the new image did not report healthy within 300 s. Last response:" >&2
curl -s --max-time 10 "https://$HOST/health" >&2 || true
echo >&2
echo "VM console: gcloud compute instances get-serial-port-output $VM --zone $ZONE --project $PROJECT | tail -50" >&2
exit 1
