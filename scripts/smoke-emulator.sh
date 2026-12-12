#!/usr/bin/env bash
# End-to-end smoke against the Firestore emulator: boot the real server and
# CLI, create a tenant and key, and hit the API. Start the emulator first,
# then run this from Git Bash (on Windows, `firebase emulators:exec` may hand
# the script to WSL's bash, which has the wrong node):
#   firebase emulators:start --only firestore --project demo-xeno &
#   FIRESTORE_EMULATOR_HOST=127.0.0.1:8781 bash scripts/smoke-emulator.sh
set -euo pipefail
cd "$(dirname "$0")/.."

export NODE_ENV=development
export LOG_LEVEL=warn
export PORT=3979
export MACHINE_ID=smoke-1
export COOKIE_ENCRYPTION_KEY="$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")"
export FIREBASE_PROJECT_ID=demo-xeno
export API_RATE_LIMIT_PER_MINUTE=1000
echo "bash=$(command -v bash) node=$(command -v node) $(node --version) keylen=${#COOKIE_ENCRYPTION_KEY} emulator=${FIRESTORE_EMULATOR_HOST:-unset}"

node packages/api/dist/index.js > smoke-server.log 2>&1 &
SERVER_PID=$!
trap 'kill $SERVER_PID >/dev/null 2>&1 || true; rm -f smoke-server.log' EXIT

for i in $(seq 1 40); do
  curl -sf "http://127.0.0.1:$PORT/live" >/dev/null 2>&1 && break
  sleep 0.5
done

TENANT=$(node packages/api/dist/cli.js tenant create --name Smoke --plan internal | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).id))")
KEY=$(node packages/api/dist/cli.js key create --tenant "$TENANT" --label smoke 2>/dev/null | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).key))")
echo "tenant=$TENANT key=${KEY:0:16}..."

echo "--- health"
curl -s "http://127.0.0.1:$PORT/health" | cut -c1-260; echo
echo "--- /v1/me"
curl -s -H "Authorization: Bearer $KEY" "http://127.0.0.1:$PORT/v1/me"; echo
echo "--- unauthenticated"
curl -s -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:$PORT/v1/me"
echo "--- validation"
curl -s -X POST -H "Authorization: Bearer $KEY" -H 'content-type: application/json' -d '{"cookies":{}}' "http://127.0.0.1:$PORT/v1/accounts"; echo
echo "--- docs"
curl -s -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:$PORT/docs/"
echo "--- openapi route count"
curl -s "http://127.0.0.1:$PORT/openapi.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(Object.keys(JSON.parse(s).paths).length))"
echo "--- server log tail"
tail -5 smoke-server.log
