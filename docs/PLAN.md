# Plan

Source for every port is `dmpro-v2/services/automation/src` (clone at
`C:\OpenWRT\dmpro-api\dmpro-v2`). Line counts are the original files.

## Phase 0: repo skeleton (done 2026-09-09)

Workspace, Fastify service with `/live`, `/health`, `/docs`, `/openapi.json`,
typed config, Firestore bootstrap, deny-all rules, CI, Dockerfile, decisions.

## Phase 1: extract the X client into `@xeno/x-client` (done 2026-09-09)

Ported from `twitter-graphql/*` with every network call stubbed in tests.

| Module | Source | What changed in the port |
|---|---|---|
| `http-client.ts` | `http-client.ts` | Verbatim. Fingerprint constants exported. |
| `classify.ts` | `client.ts` classification | Verbatim table; pino replaced by the logger interface. |
| `transaction-id.ts` | `client.ts` TX cache | Verbatim. |
| `headers.ts` | `client.ts` header builders | Bearer token is a parameter, default is the public web token. |
| `query-id-discovery.ts` | same | Verbatim; deprecated aliases dropped. |
| `token-bucket.ts` | same | Added `configureRateLimits` and `resetRateLimiter`. |
| `dm-inbox.ts` | `client.ts` DM parsing | Pure functions split out. |
| `client.ts` | `client.ts` operations | `XClient` takes an options object; the repeated fetch/classify boilerplate is one `requestJson` helper; user parsing shared between the two lookups. 3,440 lines became about 1,100 with identical behaviour. |
| `parsers/*` | `*-parser.ts` | Verbatim; `TwitterFollowerLead` is now `XLead`. |

Deliberately not ported:

- `utils/x-rate-limit-detector.ts`. It inspects rendered HTML pages from the
  dead Playwright path; nothing in the HTTP client produces such pages.
- `session-store.ts`. It is the Convex binding; phase 2 rebuilds it on
  Firestore as `createClientForAccount`.

Deferred: the Chrome 120 fingerprint refresh. Chrome randomises TLS extension
order since 110, so a hand-edited JA3 for a newer major would be worse than
the old, self-consistent capture. Refreshing needs a real capture of JA3,
HTTP/2 SETTINGS and header order from one browser version, changed together.

Type strictness: the package compiles under `strict` and
`noUncheckedIndexedAccess`; only `exactOptionalPropertyTypes` is off, because
the ported code assigns `undefined` to optional fields throughout.

## Phase 2: state layer on Firestore (done 2026-09-09)

`packages/api/src/store` holds one repository per collection behind a single
`createStore(db, cipher)`; `packages/api/src/x/client-factory.ts` replaces
DMpro's Convex session store.

| Repository | Guarantees |
|---|---|
| `TenantRepo` | plan defaults, limits, suspend |
| `ApiKeyRepo` | plaintext shown once; SHA-256 hash is the document id; one read to verify; revoke is tenant-scoped |
| `AccountRepo` | account limit and per-tenant uniqueness enforced in a transaction; tenant-scoped reads; delete cascades session, proxy assignment and lock |
| `SessionRepo` | AES-256-GCM cookies at rest, only the three cookies the client needs, rotation counter |
| `JobRepo` | transactional claim by priority then age, owner-checked lease renew, complete and fail, retry with `availableAt`, expired-lease requeue, tenant-scoped cancel, `onSnapshot` watcher, finished-job purge |
| `AccountLockRepo` | one owner per account until the lock lapses |
| `DailyUsageRepo` | `reserve` takes a slot only inside the limit, in a transaction |
| `ProxyRepo` | encrypted credentials, provider reconcile, sticky least-loaded assignment, health and bans |

Production: GCP project `xeno-api-prod` under the outbound-group.com org,
Firestore Native in `us-central1`, registered with Firebase, deny-all rules
released, the nine composite indexes from `firestore.indexes.json` created.
No billing account is linked, so the project is on the free tier. Two
consequences: Firestore's native TTL policy is unavailable (it needs
billing), so `JobRepo.purgeFinished` does that work from the maintenance
loop; and the `firebase` CLI is logged in as a different account, so rules
and indexes were pushed with the gcloud identity through the REST API and
`gcloud firestore indexes composite create`.

Tests run against the Firestore emulator on port 8781 (`npm run
test:emulator`; CI installs Java and firebase-tools). The store tests are
skipped when `FIRESTORE_EMULATOR_HOST` is unset so `npm test` stays fast.

## Phase 3: routes and dispatcher (done 2026-09-09)

Routes: see [API.md](API.md); every one is in the generated OpenAPI
document with bearer security. Auth is a Fastify plugin (`auth.ts`) that
verifies the key in one Firestore read, rate-limits per key in memory, and
exposes `requireScope` for routes. X operations reach routes through an
injected `XOps` so route tests never touch X.

Dispatcher (`dispatcher/`):

- One `onSnapshot` on pending jobs wakes a debounced `drain()`. Drain groups
  pending work by account, takes the account lock, and runs that account's
  jobs one after another under a job lease renewed every third of the lease.
- Handlers for `dm.send`, `follow` and the five scrape kinds. DM sends
  respect the UTC send window and the daily quota (both defer without
  spending an attempt), resolve the recipient, warm the session once per
  process, send, and record the message. Scrapes write each page as it
  lands.
- `retry.ts` maps failures: session and suspension flip the account and
  fail; closed DMs and missing users fail; rate limits wait for X's reset;
  proxy errors retry in two minutes and mark the proxy; the rest back off
  exponentially. `NO_PROXY` defers.
- Maintenance every 60 s: requeue lapsed leases, sweep lapsed locks, purge
  finished jobs, re-drain.

Proxy pool (`proxies/`): Webshare v2 listing with pagination or a static
`PROXY_LIST`, egress health checks in batches, and the usable URLs handed to
the x-client transaction-id fallback. Refreshes every 30 minutes.

CLI (`cli.ts`, `npm run cli`): `tenant create`, `key create`, `key list`,
`account list`, `proxy add`, `proxy list`, `job list`. This is how the first
tenant and key come into existence.

Tests: 64 in the api package, all but the pure ones against the emulator.
Each test file gets its own emulator project so parallel files never share
data; a dispatcher test that times out cannot poison the next test.

## Phase 3b: X login and provisioning (done 2026-09-09; login deprecated 2026-09-10)

The login flow below never worked against live X: the onboarding flow
start answers error 131 to non-browser clients regardless of credentials,
which is why DMpro only ever onboarded by cookie import. The routes are
marked deprecated and cookie import is the supported path.

`@xeno/x-client/login.ts` drives X's onboarding task API (guest token, JS
instrumentation, identifier, optional alternate identifier, password,
duplication check, 2FA or email code, success) through the impersonating
client and the account's proxy. The flow is resumable: a challenge returns
a serialisable state that `continueLogin` picks up. `LoginRepo` stores that
state encrypted for ten minutes with a five-answer budget, and the routes
`POST /v1/accounts/login` and `POST /v1/accounts/login/{loginId}` expose it
as 201 account or 202 challenge. `totpSecret` answers authenticator 2FA
inline. SSO-only accounts get `LOGIN_PASSWORD_NOT_SET` with instructions.

`ADMIN_API_KEY` enables `/v1/admin` for tenant and key provisioning over
HTTP; the CLI remains for local use.

## Phase 4: deployment (done 2026-09-09) and staging soak (open)

Hosting decision: not Cloud Run. The dispatcher needs an always-on process
with CPU between requests, which on Cloud Run is about US$45 a month; one
`e2-micro` in us-central1 is inside GCP's always-free tier. Billing is now
linked to the project (required for Compute), with an expected bill of
zero while Firestore stays inside its free quota.

What exists: `xeno-api-prod` VM (Container-Optimized OS, static IP
34.56.68.142, `https://34-56-68-142.sslip.io`), service account
`xeno-api@xeno-api-prod.iam.gserviceaccount.com` with Firestore, Secret
Manager, Artifact Registry and logging roles, Artifact Registry repo
`xeno`, secrets `xeno-cookie-key`, `xeno-admin-key` (both generated),
`xeno-webshare-key` (empty until a Webshare key is added), and
`xeno-internal-tenant-key` holding the first tenant's API key. Deploys go
through `scripts/deploy-vm.sh`. The README lists the three COS traps.

Soak: real accounts, real proxies, one machine, conservative limits, a week
of logs before any tenant other than ourselves. Needs a Webshare key
(`gcloud secrets versions add xeno-webshare-key --data-file=-`) and one X
account's credentials or cookies.

## Open questions

- Tweet publishing was never part of DMpro. If it is wanted, it is a new
  `CreateTweet` GraphQL operation on the client plus a job type. Decide after
  phase 3.
- Whether callers need webhooks for job completion or polling is enough.
