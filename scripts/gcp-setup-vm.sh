#!/usr/bin/env bash
# One-time GCP setup for the Xeno VM: service account, Artifact Registry
# repo, secrets, static IP, firewall, and the e2-micro instance running
# Container-Optimized OS with deploy/vm/cloud-init.yaml. Idempotent: every
# step checks before creating. Run from Git Bash with gcloud authenticated
# as the project owner.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=${PROJECT:-xeno-api-prod}
REGION=${REGION:-us-central1}
ZONE=${ZONE:-us-central1-a}
VM=${VM:-xeno-api}
SA_NAME=xeno-api
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"
REPO=xeno
IMAGE_BASE="$REGION-docker.pkg.dev/$PROJECT/$REPO/api"
GSM_SECRETS="COOKIE_ENCRYPTION_KEY=xeno-cookie-key,ADMIN_API_KEY=xeno-admin-key,WEBSHARE_API_KEY=xeno-webshare-key"
# gcloud splits --metadata values on commas, so this one travels via a file.
GSM_FILE=$(mktemp)
printf '%s' "$GSM_SECRETS" > "$GSM_FILE"
trap 'rm -f "$GSM_FILE"' EXIT

g() { gcloud --project "$PROJECT" --quiet "$@"; }

echo "--- service account"
if ! g iam service-accounts describe "$SA" >/dev/null 2>&1; then
  g iam service-accounts create "$SA_NAME" --display-name="Xeno API VM"
fi
for role in roles/datastore.user roles/artifactregistry.reader roles/logging.logWriter roles/monitoring.metricWriter roles/secretmanager.secretAccessor; do
  g projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="$role" --condition=None >/dev/null
done
echo "$SA"

echo "--- cloud build identity"
# Projects created after 2024 no longer grant the Compute default service
# account Editor, and Cloud Build runs as that account: it needs the
# builder role to read the source upload, write logs and push the image.
PROJECT_NUMBER=$(g projects describe "$PROJECT" --format="value(projectNumber)")
BUILD_SA="$PROJECT_NUMBER-compute@developer.gserviceaccount.com"
g projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$BUILD_SA" --role=roles/cloudbuild.builds.builder --condition=None >/dev/null
echo "$BUILD_SA"

echo "--- artifact registry"
if ! g artifacts repositories describe "$REPO" --location="$REGION" >/dev/null 2>&1; then
  g artifacts repositories create "$REPO" --repository-format=docker --location="$REGION" --description="Xeno images"
fi
echo "$IMAGE_BASE"

echo "--- secrets"
ensure_secret() {
  local name=$1 generate=$2
  if ! g secrets describe "$name" >/dev/null 2>&1; then
    g secrets create "$name" --replication-policy=automatic >/dev/null
  fi
  if ! g secrets versions list "$name" --format="value(name)" --filter="state=enabled" | grep -q .; then
    if [ "$generate" = "cookie" ]; then
      node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))" | g secrets versions add "$name" --data-file=- >/dev/null
      echo "$name: generated"
    elif [ "$generate" = "token" ]; then
      node -e "process.stdout.write('xeno_admin_'+require('node:crypto').randomBytes(24).toString('base64url'))" | g secrets versions add "$name" --data-file=- >/dev/null
      echo "$name: generated"
    else
      echo "$name: created with NO version; add one with: gcloud secrets versions add $name --data-file=- --project $PROJECT"
    fi
  else
    echo "$name: present"
  fi
}
ensure_secret xeno-cookie-key cookie
ensure_secret xeno-admin-key token
ensure_secret xeno-webshare-key none

echo "--- static ip"
if ! g compute addresses describe "$VM-ip" --region="$REGION" >/dev/null 2>&1; then
  g compute addresses create "$VM-ip" --region="$REGION" >/dev/null
fi
IP=$(g compute addresses describe "$VM-ip" --region="$REGION" --format="value(address)")
HOST="$(echo "$IP" | tr . -).sslip.io"
echo "$IP -> https://$HOST"

echo "--- firewall"
if ! g compute firewall-rules describe xeno-web >/dev/null 2>&1; then
  g compute firewall-rules create xeno-web --allow=tcp:80,tcp:443 --target-tags=xeno-web --source-ranges=0.0.0.0/0 >/dev/null
fi

echo "--- vm"
IMAGE="${IMAGE:-$IMAGE_BASE:latest}"
if ! g compute instances describe "$VM" --zone="$ZONE" >/dev/null 2>&1; then
  g compute instances create "$VM" \
    --zone="$ZONE" \
    --machine-type=e2-micro \
    --image-family=cos-stable --image-project=cos-cloud \
    --boot-disk-size=20GB --boot-disk-type=pd-standard \
    --address="$IP" \
    --tags=xeno-web \
    --service-account="$SA" --scopes=cloud-platform \
    --metadata="xeno-image=$IMAGE,xeno-host=$HOST" \
    --metadata-from-file="user-data=deploy/vm/cloud-init.yaml,xeno-gsm-secrets=$GSM_FILE" >/dev/null
  echo "created $VM"
else
  g compute instances add-metadata "$VM" --zone="$ZONE" \
    --metadata="xeno-image=$IMAGE,xeno-host=$HOST" \
    --metadata-from-file="user-data=deploy/vm/cloud-init.yaml,xeno-gsm-secrets=$GSM_FILE" >/dev/null
  echo "$VM exists; metadata refreshed"
fi

echo
echo "Admin key: gcloud secrets versions access latest --secret=xeno-admin-key --project $PROJECT"
echo "Deploy:    bash scripts/deploy-vm.sh"
echo "API:       https://$HOST"
