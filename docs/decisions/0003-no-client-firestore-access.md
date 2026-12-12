# 0003: No client access to Firestore

**Status:** accepted, 2026-09-09

## Context

DMpro's blocking security findings all had one root cause: ownership and
admin checks lived in the Next.js route layer, but Convex functions were
reachable from the browser with no token and most did no identity check. The
shared auth helper failed open when unauthenticated.

## Decision

Xeno ships `firestore.rules` that deny every client read and write. The API
server, using the Admin SDK, is the only principal. No web API key, no client
SDK, no Firebase Auth.

Tenant ownership is enforced in the data layer: every tenant-readable
document carries `tenantId` and every repository method takes the caller's
tenant and filters on it. Route handlers never pass a caller-supplied tenant
or user id through.

## Consequences

A leaked project id or web key exposes nothing. Adding a dashboard later
means adding it behind the API, not beside it.
