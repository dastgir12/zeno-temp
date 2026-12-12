#!/usr/bin/env bash
# Enable Google sign-in for the console: store the OAuth web client id in
# instance metadata and restart the API container so it picks it up.
#   bash scripts/set-google-client.sh 1234567890-abc.apps.googleusercontent.com
set -euo pipefail
PROJECT=${PROJECT:-xeno-api-prod}
ZONE=${ZONE:-us-central1-a}
VM=${VM:-xeno-api}
CLIENT_ID=${1:?client id required}

gcloud compute instances add-metadata "$VM" --zone "$ZONE" --project "$PROJECT" --quiet \
  --metadata="xeno-google-client-id=$CLIENT_ID" >/dev/null
gcloud compute ssh "$VM" --zone "$ZONE" --project "$PROJECT" --quiet --strict-host-key-checking=no \
  --command "sudo bash /var/lib/xeno/update.sh" 2>&1 | tail -1
HOST=$(gcloud compute instances describe "$VM" --zone "$ZONE" --project "$PROJECT" --format="value(metadata.items.xeno-host)")
for i in $(seq 1 30); do
  if curl -sf --max-time 10 "https://$HOST/console/api/config" 2>/dev/null | grep -q '"configured":true'; then
    echo "console sign-in enabled at https://$HOST/console/"
    exit 0
  fi
  sleep 5
done
echo "the server did not report the client id within 150 s" >&2
exit 1
