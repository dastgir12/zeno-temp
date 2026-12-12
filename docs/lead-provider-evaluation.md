# Lead Provider Evaluation: Definite API vs Apify (`altimis/scweet`) vs `@xeno/x-client`

This document captures the architectural trade-offs, integration status, and the standardized benchmark protocol for Xeno's three `LeadProvider` implementations.

## 1. Provider Comparison Matrix

| Dimension | Internal Definite API | Apify (`altimis/scweet`) | `@xeno/x-client` (In-House) |
|---|---|---|---|
| **Authentication / Risk** | Cookie-less (internal API key) — **zero customer X account ban risk** | Cookie-less (Apify cloud) — **zero customer X account ban risk** (note: third-party scraping still carries platform ToS/legal risk and PII retention obligations for Xeno) | Uses customer's X cookies + residential proxy — **carries X rate-limit / suspension risk** |
| **Repo / Integration Status** | **Pending schema confirmation** (`isConfigured() === false` stub) | **Implemented** (`ApifyScweetLeadProvider`, async run + resume-on-retry + cost cap) | **Implemented** (`XClientLeadProvider`, explicit opt-in only) |
| **Supported Modes** | Pending confirmation (expected: `search`, `followers`, `following`) | `search`, `followers`, `following` (unverified for `repliers`/`community`; excluded from `capabilities()`) | All 5: `search`, `followers`, `following`, `repliers`, `community` |
| **Numeric `xUserId` Guarantee** | Pending sample payload | Normalized from `user_id`/`rest_id`/`id_str`; rows lacking numeric ID go to `discoverUnresolved` | Guaranteed numeric `xUserId` from X GraphQL |
| **`canDm` Availability** | Unknown until schema confirmed (`null` default) | Usually unavailable (`null`); never inferred as `false` | Returned on lookup/some endpoints (`true`/`false`/`null`) |
| **Cost Model** | Internal infra | Pay-per-result / compute (`APIFY_MONTHLY_BUDGET_USD` + `maxTotalChargeUsd` guard) | Residential proxy bandwidth + per-account daily quota |
| **Latency Profile** | Pending live benchmark | Asynchronous actor run (seconds to minutes) | Paced per account (token bucket + min gap) |

## 2. Routing & Safety Rules Implemented

1. **No Silent Cookie Fallback:** `LeadProviderChain` only tries cookie-less providers (`definite` → `apify`) by default. `@xeno/x-client` runs **only** when the caller explicitly passes `provider: 'x-client'` or `allowCookieFallback: true` with an `accountId`. Otherwise, unavailable cookie-less providers return `424 NO_COOKIELESS_PROVIDER`.
2. **Explicit Capabilities:** Each provider declares `capabilities().modes`. Requests for an unsupported mode (e.g., `community` on Apify-only without cookie opt-in) fail fast with `400 UNSUPPORTED_MODE`.
3. **Failure-Only Fallback + Circuit Breaker:** The chain falls back only on provider errors/timeouts/5xx (never on low result count), propagates retryable failures on the default path for job-level resume, and opens a 5-minute circuit breaker after 3 consecutive infrastructure failures (`TIMEOUT`, `AUTH_ERROR`, retryable `5xx`/`429`).
4. **Spend & Quota Controls:**
   - Per-tenant daily row quota (`discoverLeadsPerDay`, `maxLeadsPerDiscover`) via atomic reserve-then-reconcile persisted on the job payload.
   - Global monthly Apify budget (`APIFY_MONTHLY_BUDGET_USD`) via atomic `ProviderUsageRepo.reserveBudget` + `maxTotalChargeUsd` cap (`>= $0.05` floor) + maintenance crash sweeper.
   - `apifyRunId` persisted immediately on run creation so both chain retries and job retries resume polling instead of launching duplicate paid runs.
   - `Idempotency-Key` claimed atomically before job enqueue to prevent double-click duplicate runs.
   - `APIFY_API_TOKEN` remains unset in production until a live `$1` `altimis/scweet` run verifies exact field shapes (`scrape`, `search_terms`, `urls`, `relationships`, `max_items`) into test fixtures, and Apify console hard monthly spend cap is enabled.

## 3. Definite API — Open Questions for Isheraz

Before wiring `DefiniteLeadProvider.discover()`, confirm these three items:
1. **Base URL & Auth Header:** Exact endpoint path(s) and header format (`Authorization: Bearer ...` vs `X-API-Key`).
2. **Supported Modes & Parameters:** Which of `search`, `followers`, `following`, `repliers`, `community` are supported, and exact pagination/limit parameters.
3. **Sample JSON Response:** Real response payload showing whether numeric X user ID (`xUserId`/`rest_id`) and `canDm` are returned.

## 4. Live Benchmark Protocol (To Populate With Production Keys)

Run the same 3 representative queries (`search: "saas founder"`, `followers: "levelsio"`, `following: "sama"`, `maxLeads: 100`) against each configured provider and record:

| Metric | How to Measure | Definite API | Apify (`altimis/scweet`) | `@xeno/x-client` |
|---|---|---|---|---|
| **Field Completeness (%)** | % populated across `xUserId`, `bio`, `followerCount`, `canDm`, `isVerified` | *Pending schema* | *Pending `APIFY_API_TOKEN`* | *Baseline via X GraphQL* |
| **Speed (100 leads)** | Median wall-clock seconds across 5 runs | *Pending schema* | *Pending `APIFY_API_TOKEN`* | *Paced by `X_MIN_GAP_MS`* |
| **Cost / 1,000 leads** | `usageTotalUsd` / leads * 1,000 | *Pending schema* | *Pending `APIFY_API_TOKEN`* | *Proxy GB cost only* |
| **Failure Rate (/ 20 runs)** | Non-200 / timeout count out of 20 runs | *Pending schema* | *Pending `APIFY_API_TOKEN`* | *Depends on session health* |
