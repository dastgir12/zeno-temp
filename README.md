# Xeno API

Headless X/Twitter automation as an API. No front end. A tenant holds an API
key, connects X accounts by importing their session cookies, and then sends
direct messages, syncs inboxes, follows accounts and scrapes leads through
authenticated JSON endpoints.

Xeno is the automation engine from DMpro (`services/automation` in
`dmpro-v2`) with the web app, Convex and the campaign workflow engine removed.
The X client, its anti-bot stack and its error handling are carried over; the
state layer is rebuilt on Firestore. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
and the decision records in [docs/decisions](docs/decisions).

## Layout

| Path | What it is |
|---|---|
| `packages/x-client` | Cookie-auth X client with Chrome TLS impersonation. No datastore, no framework. |
| `packages/api` | Fastify service: tenancy, API keys, job queue, quotas, proxies, routes. |
| `extension/` | Browser extension (MV3) that connects a customer's own account by collecting its session cookies, replacing manual copy/paste. |
| `docs/` | Architecture, plan, decision records, API sketch. |
| `firestore.rules` | Deny-all. The API server is the only principal. |

## Requirements

- Node 22 (`.nvmrc`)
- A dedicated Firebase project with Firestore in Native mode
- Webshare proxies (nothing reaches x.com without one). The rotating
  residential plan is the intended one: `PROXY_MODE=residential` gives every
  X account its own sticky session in the account's own country. A fixed
  proxy list (`PROXY_MODE=list`) also works, one account per IP.

## Develop

```bash
npm ci
cp .env.example .env
npm run dev
```

The service listens on port 3002. `GET /live` is liveness, `GET /health`
includes a Firestore probe, `GET /docs` is Swagger UI and `GET /openapi.json`
is the generated spec.

To run against the Firestore emulator instead of a real project:

```bash
npx firebase-tools emulators:start --only firestore
```

then set `FIRESTORE_EMULATOR_HOST=127.0.0.1:8781` in `.env`.

## Operator console

`/console/` on the same server is a small web app for operators: sign in
with a Google Workspace account on the allowed domain (`outbound-group.com`
by default), manage tenants, create, rotate and revoke API keys, and run a
demo of the whole customer flow against the public API with a real key:
connect an X account by pasting its browser cookies, send a
DM, read the inbox, scrape leads, watch jobs. Every operator action is
logged with the operator's email.

Sign-in needs a Google OAuth web client id, created once in the Cloud
Console for `xeno-api-prod` (APIs & Services, Credentials, "OAuth client
ID", type Web application; set the consent screen to Internal and add the
API's origin `https://34-56-68-142.sslip.io` as an authorized JavaScript
origin). Then:

```bash
bash scripts/set-google-client.sh <client-id>.apps.googleusercontent.com
```

Until that is done the console shows a "not configured" notice. Locally,
`scripts/dev-console.sh` runs the console against the emulator with a dev
sign-in button (`CONSOLE_DEV_USER`), which production ignores.

## Connecting accounts

An account is connected by importing the session cookies of a signed-in
browser. Two ways in, one server contract:

- **Manual** — paste the raw `Cookie` header or a Cookie-Editor JSON export
  into `POST /v1/accounts` (or the operator console's demo flow). The server
  picks out `auth_token` / `ct0` / `twid`, keeps the rest of the jar, verifies
  the session through the account's proxy and stores it encrypted.
- **Browser extension** — [`extension/`](extension/README.md) is a Manifest V3
  extension that reads the customer's *own* x.com cookies and posts the same
  array, so nobody hand-copies anything. It reads cookies only on an explicit
  Connect click (or when the login cookie rotates), sends them only to the
  backend URL the operator enters, and collects no device or browser
  fingerprint. It is a convenience wrapper over the connect endpoint, not a new
  capability.

When a session rotates because of a real re-login (`auth_token` changes), the
extension pushes the fresh cookies to `PUT /v1/accounts/:id/session`. That
endpoint re-verifies and replaces the stored session in place, guarding that
the new cookies belong to the same X user, so the account is refreshed rather
than duplicated or hijacked. `ct0` (CSRF) rotates on nearly every request and
is persisted by the client itself, so it needs no re-push. LinkedIn is
supported by the extension for collection only; auto-resync stays off until
that product's backend exposes an equivalent endpoint.

Each account view carries a derived `health` (`healthy` / `stale` /
`needs_reauth` / `suspended` / `disabled`) with a plain-language `action`, so an
expired session says to reconnect rather than leaving you to decode an error.
A completed job re-proves the session and refreshes `lastVerifiedAt`, so a
working account never reads `stale`; `GET /v1/accounts` and `/v1/me` roll the
states into a fleet summary. See [docs/API.md](docs/API.md#account-health).

## Bootstrap

The first tenant and key are created with the operator CLI, which needs
the same `COOKIE_ENCRYPTION_KEY` as the server:

```bash
npm run build
npm run cli --workspace @xeno/api -- tenant create --name "Acme" --plan pro
npm run cli --workspace @xeno/api -- key create --tenant <tenantId> --label first
npm run cli --workspace @xeno/api -- proxy add --url http://user:pass@host:port
```

Then read [docs/API.md](docs/API.md).

## Verify

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

Tests must never reach the network. Anything that talks to x.com is exercised
against recorded fixtures.

## Deploy

Production runs on one free-tier `e2-micro` in `xeno-api-prod` (us-central1)
on Container-Optimized OS: the API container plus Caddy terminating HTTPS
with a Let's Encrypt certificate for the instance's `sslip.io` name. The VM
uses its own service account for Firestore and Secret Manager; no key file
exists anywhere. Secrets (`xeno-cookie-key`, `xeno-admin-key`,
`xeno-webshare-key`) are read at boot through `GSM_SECRETS`.

```bash
bash scripts/gcp-setup-vm.sh   # one-time: service account, registry, secrets, IP, firewall, VM
bash scripts/deploy-vm.sh      # every release: Cloud Build image tagged with the commit, then roll
```

A deploy is a metadata update: the VM's watcher long-polls the metadata
server, pulls the new tag and recreates the container, and the script waits
until `/health` reports that image. No SSH is involved. To inspect the box:

```bash
gcloud compute ssh xeno-api --zone us-central1-a --project xeno-api-prod -- sudo docker logs xeno-api
```

`Dockerfile` builds a single image that runs `packages/api`. It contains no
browser: the cycletls sidecar is a prebuilt Go binary installed by npm. Any
container host works; the process needs `FIREBASE_PROJECT_ID` plus either a
mounted service-account file or an ambient identity with Firestore access.

Three things about Container-Optimized OS that cost time: `/var` is mounted
`noexec` (scripts run via `/bin/bash`), `/root` is read-only (Docker config
lives under `/var/lib/xeno`), and `gcloud --metadata` splits values on
commas (the secret list travels via `--metadata-from-file`).
