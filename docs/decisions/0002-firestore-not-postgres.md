# 0002: Firestore, not Postgres

**Status:** accepted, 2026-09-09

## Context

The worker kept all state in Convex through 108 distinct functions: sessions,
proxy registry, a durable job queue with leases, account locks, quotas, usage
and message records. Xeno has to own that state. Postgres was the first
suggestion; a free Firebase project was the counter-proposal.

## Decision

Firestore in Native mode, in a Firebase project dedicated to Xeno.

## Reasons

- Convex is a document store with transactional mutations. Firestore has the
  same shape, so the 108 calls map almost one for one. Postgres would reshape
  each into relational tables.
- The free quota (50k reads, 20k writes, 20k deletes per day) covers roughly
  3,000 DMs a day at six writes per job, more than a handful of X accounts can
  send safely. Overage is cents per 100k operations.
- Firestore transactions give the claim-with-lease semantics the queue needs.

## Rules that follow

- Listeners, not polling. `onSnapshot` on the pending-jobs query; reads bill
  only on change.
- Every job claim, lock acquire and quota increment runs inside a transaction.
- Finished jobs get a TTL field so deletes happen without a sweep.
- Cookies are encrypted at application level with `COOKIE_ENCRYPTION_KEY`.
  Firestore's at-rest encryption is not a substitute.

## Consequences

No ad hoc SQL. Fair scheduling across accounts needs the composite indexes in
`firestore.indexes.json`. Reporting, if ever needed, exports to BigQuery.
