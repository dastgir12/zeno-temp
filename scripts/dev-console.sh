#!/usr/bin/env bash
# Local console session against the Firestore emulator with the dev sign-in
# enabled. Starts the emulator, builds, and runs the server on port 3002.
# Real X calls will hit NO_PROXY unless PROXY_LIST is set in the environment.
set -euo pipefail
cd "$(dirname "$0")/.."

export NODE_ENV=development
export LOG_LEVEL=${LOG_LEVEL:-info}
export PORT=${PORT:-3002}
export MACHINE_ID=dev-console
export FIREBASE_PROJECT_ID=demo-xeno
export FIRESTORE_EMULATOR_HOST=127.0.0.1:8781
export COOKIE_ENCRYPTION_KEY=${COOKIE_ENCRYPTION_KEY:-$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")}
export CONSOLE_DEV_USER=${CONSOLE_DEV_USER:-dev@outbound-group.com}
export API_RATE_LIMIT_PER_MINUTE=1000

npm run build >/dev/null
firebase emulators:start --only firestore --project demo-xeno > .emulator.log 2>&1 &
EMU=$!
trap 'kill $EMU >/dev/null 2>&1 || true' EXIT
for i in $(seq 1 60); do grep -q "All emulators ready" .emulator.log 2>/dev/null && break; sleep 1; done
exec node packages/api/dist/index.js
